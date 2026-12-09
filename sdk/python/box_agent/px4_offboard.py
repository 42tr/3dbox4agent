"""PX4 multicopter pre-integration contract. Pure state/packet logic; no transport or arming.
Reference: docs.px4.io/v1.16/en/flight_modes/offboard and MAVLink common message 84.
"""
import math
import struct


def east_up_south_to_ned(vector):
    if len(vector) != 3 or any(not isinstance(n, (int, float)) or not math.isfinite(n) for n in vector):
        raise ValueError('finite 3D vector required')
    return [-vector[2], vector[0], -vector[1]]


def ned_to_east_up_south(vector):
    return [vector[1], -vector[2], -vector[0]] if east_up_south_to_ned(vector) is not None else None


def _crc(data):
    value = 0xffff
    for byte in data:
        temporary = byte ^ (value & 0xff)
        temporary ^= (temporary << 4) & 0xff
        value = ((value >> 8) ^ (temporary << 8) ^ (temporary << 3) ^ (temporary >> 4)) & 0xffff
    return value


def velocity_packet(velocity, yaw_rate=0, *, time_boot_ms=0, sequence=0, system_id=255, component_id=190,
                    target_system=1, target_component=1):
    velocity = east_up_south_to_ned(velocity)
    if not math.isfinite(yaw_rate) or not 0 <= time_boot_ms <= 0xffffffff or any(type(n) is not int or not 1 <= n <= 255 for n in [system_id, component_id, target_system, target_component]):
        raise ValueError('invalid MAVLink setpoint')
    # Ignore position (1|2|4), acceleration (64|128|256) and yaw (1024).
    # Velocity XYZ and yaw-rate are enabled. Force bit is deliberately clear.
    payload = struct.pack('<I11fHBBB', time_boot_ms, 0, 0, 0, *velocity, 0, 0, 0, 0, yaw_rate,
                          1479, target_system, target_component, 1)
    header = bytes([len(payload), 0, 0, sequence % 256, system_id, component_id, 84, 0, 0])
    return b'\xfd' + header + payload + struct.pack('<H', _crc(header + payload + bytes([143])))


class OffboardContract:
    """Deterministic guard driven by explicit monotonic seconds and telemetry.

    This class emits velocity tuples/packets for a future transport. It does not
    request modes, arm a vehicle or override PX4 failsafe parameters.
    """
    def __init__(self, *, max_speed=2, max_yaw_rate=1, max_height=10, heartbeat_timeout=1,
                 command_timeout=.3, max_acceleration=2):
        if any(not math.isfinite(n) or n <= 0 for n in [max_speed, max_yaw_rate, max_height, heartbeat_timeout, command_timeout, max_acceleration]):
            raise ValueError('invalid Offboard limits')
        self.max_speed, self.max_yaw_rate, self.max_height = max_speed, max_yaw_rate, max_height
        self.heartbeat_timeout, self.command_timeout, self.max_acceleration = heartbeat_timeout, command_timeout, max_acceleration
        self.state, self.reason = 'idle', None
        self._heartbeat, self._stream_started, self._last_sent, self._last_command = None, None, None, None
        self._position, self._offboard, self._valid, self._manual = [0, 0, 0], False, False, False
        self._desired, self._velocity, self._yaw_rate = [0, 0, 0], [0, 0, 0], 0
        self._now = 0

    def _time(self, now):
        if not math.isfinite(now) or now < self._now:
            raise ValueError('monotonic clock required')
        self._now = now

    def telemetry(self, now, *, position, position_valid, offboard=False, manual_override=False):
        self._time(now)
        east_up_south_to_ned(position)
        self._heartbeat, self._position, self._valid = now, list(position), bool(position_valid)
        self._offboard, self._manual = bool(offboard), bool(manual_override)
        if self._manual:
            self.stop('manual_takeover')
        elif self.state == 'active' and (not self._offboard or not self._valid):
            self.stop('offboard_or_position_lost')

    def begin(self, now):
        self._time(now)
        if self._heartbeat is None or now-self._heartbeat > self.heartbeat_timeout or not self._valid or self._manual:
            raise RuntimeError('fresh position telemetry and operator release required')
        self.state, self.reason, self._stream_started, self._last_sent = 'warming', None, now, None
        self._desired, self._velocity, self._yaw_rate, self._last_command = [0, 0, 0], [0, 0, 0], 0, None

    def engage(self, now):
        self._time(now)
        if self.state != 'warming' or self._last_sent is None or now-self._last_sent >= .5 or now-self._stream_started <= 1 or not self._offboard or not self._valid or self._manual or now-self._heartbeat > self.heartbeat_timeout:
            raise RuntimeError('continuous >2Hz warmup for >1s and confirmed Offboard mode required')
        self.state = 'active'

    def action(self, velocity, yaw_rate, now):
        self._time(now)
        east_up_south_to_ned(velocity)
        if self.state != 'active' or not math.isfinite(yaw_rate):
            raise RuntimeError('Offboard is not active')
        speed = math.sqrt(sum(n*n for n in velocity))
        self._desired = [n*min(1, self.max_speed/(speed or 1)) for n in velocity]
        self._yaw_rate = max(-self.max_yaw_rate, min(self.max_yaw_rate, yaw_rate))
        self._last_command = now

    def tick(self, now):
        self._time(now)
        if self.state not in ('warming', 'active'):
            return None
        if self._heartbeat is None or now-self._heartbeat > self.heartbeat_timeout:
            self.stop('heartbeat_lost')
            return None
        if self._last_sent is not None and now-self._last_sent >= .5:
            self.stop('setpoint_stream_lost')
            return None
        fresh = self.state == 'active' and self._last_command is not None and now-self._last_command <= self.command_timeout
        target = self._desired if fresh else [0, 0, 0]
        if self._position[1] >= self.max_height and target[1] > 0:
            target = [target[0], 0, target[2]]
        if self._position[1] <= 0 and target[1] < 0:
            target = [target[0], 0, target[2]]
        dt = 0 if self._last_sent is None else now-self._last_sent
        change = [target[i]-self._velocity[i] for i in range(3)]
        distance = math.sqrt(sum(n*n for n in change))
        scale = min(1, self.max_acceleration*dt/(distance or 1))
        self._velocity = [self._velocity[i]+change[i]*scale for i in range(3)]
        self._last_sent = now
        return {'velocity': list(self._velocity), 'yawRate': self._yaw_rate if fresh else 0,
                'timeBootMs': int(now*1000) & 0xffffffff, 'state': self.state}

    def stop(self, reason='operator_stop'):
        self.state, self.reason = 'stopped', reason
        self._desired, self._velocity, self._yaw_rate = [0, 0, 0], [0, 0, 0], 0
