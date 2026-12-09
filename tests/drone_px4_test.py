import json
from pathlib import Path
import math
import struct
import unittest
from box_agent.px4_offboard import OffboardContract, velocity_packet, east_up_south_to_ned, ned_to_east_up_south

class ContractTests(unittest.TestCase):
    def test_coordinates_packet_and_independent_mavlink_decoder(self):
        self.assertEqual(east_up_south_to_ned([2, 3, 4]), [-4, 2, -3])
        self.assertEqual(ned_to_east_up_south([-4, 2, -3]), [2, 3, 4])
        packet = velocity_packet([2, 3, 4], .5, time_boot_ms=1000, sequence=7, system_id=42, component_id=10)
        self.assertEqual(len(packet), 65)
        self.assertEqual(struct.unpack_from('<H', packet, 58)[0], 1479)
        golden = json.loads((Path(__file__).parent/'fixtures/drone-px4-setpoint.json').read_text())
        self.assertEqual(packet.hex(), golden['hex'])
        try:
            from pymavlink.dialects.v20 import common
        except ImportError:
            return
        message = common.MAVLink(None).parse_char(packet)
        self.assertEqual(message.get_type(), 'SET_POSITION_TARGET_LOCAL_NED')
        self.assertEqual((message.vx, message.vy, message.vz), (-4, 2, -3))
        self.assertEqual((message.type_mask, message.coordinate_frame, message.yaw_rate), (1479, 1, .5))
        golden = common.MAVLink(None, srcSystem=42, srcComponent=10)
        golden.seq = 7
        expected = golden.set_position_target_local_ned_encode(1000,1,1,1,1479,0,0,0,-4,2,-3,0,0,0,0,.5).pack(golden)
        self.assertEqual(packet, expected)

    def ready(self):
        g=OffboardContract();g.telemetry(0, position=[0,2,0], position_valid=True);g.begin(0)
        for i in range(13):
            t=i/10;g.telemetry(t,position=[0,2,0],position_valid=True,offboard=i>=11);self.assertIsNotNone(g.tick(t))
        g.engage(1.2)
        return g

    def test_warmup_limits_lease_and_takeover(self):
        g=OffboardContract()
        with self.assertRaises(RuntimeError):g.begin(0)
        g=self.ready();g.action([100,100,0],10,1.2);out=g.tick(1.3)
        self.assertLessEqual(math.sqrt(sum(n*n for n in out['velocity'])),.201)
        self.assertEqual(out['yawRate'],1)
        # Expired actions decelerate to zero, never keep stale velocity forever.
        for i in range(14,20):
            t=i/10;g.telemetry(t,position=[0,2,0],position_valid=True,offboard=True);out=g.tick(t)
        self.assertTrue(all(abs(n)<1e-8 for n in out['velocity']))
        g.telemetry(2,position=[0,2,0],position_valid=True,offboard=True,manual_override=True)
        self.assertEqual(g.reason,'manual_takeover');self.assertIsNone(g.tick(2))
        with self.assertRaises(RuntimeError):g.action([1,0,0],0,2)

    def test_heartbeat_stream_mode_and_clock_losses(self):
        g=self.ready();self.assertIsNone(g.tick(1.8));self.assertEqual(g.reason,'setpoint_stream_lost')
        g=self.ready();self.assertIsNone(g.tick(2.3));self.assertEqual(g.reason,'heartbeat_lost')
        g=self.ready();g.telemetry(1.3,position=[0,2,0],position_valid=True,offboard=False);self.assertEqual(g.reason,'offboard_or_position_lost')
        with self.assertRaises(ValueError):g.tick(1.1)
        with self.assertRaises(ValueError):velocity_packet([float('nan'),0,0])

if __name__ == '__main__': unittest.main()
