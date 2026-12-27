//! Dispatch, device reports and fixed sensors share link timing and loss rules.
use crate::{
    error::{Error, Result},
    message_roll, parse,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Transport {
    Waiting,
    Delivered,
    Expired,
    Unavailable,
    Interrupted,
    Dropped,
}

#[derive(Serialize)]
pub(crate) struct Outcome {
    pub id: u64,
    pub state: Transport,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Packet {
    id: u64,
    due_tick: u64,
    expires_tick: u64,
    unavailable: bool,
    interrupted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    tick: u64,
    seed: u32,
    loss_rate: f64,
    offset: u64,
    packets: Vec<Packet>,
}

impl Packet {
    fn state(&self, tick: u64, seed: u32, loss_rate: f64, offset: u64) -> Transport {
        if tick > self.expires_tick {
            Transport::Expired
        } else if tick < self.due_tick {
            Transport::Waiting
        } else if self.unavailable {
            Transport::Unavailable
        } else if self.interrupted {
            Transport::Interrupted
        } else if message_roll(seed, self.id.wrapping_add(offset) as u32) < loss_rate {
            Transport::Dropped
        } else {
            Transport::Delivered
        }
    }
}

pub(super) fn tick(input: &str) -> Result<String> {
    let Batch {
        tick,
        seed,
        loss_rate,
        offset,
        packets,
    } = parse(input)?;
    if !(0.0..=1.0).contains(&loss_rate)
        || !matches!(offset, 1_000_000 | 2_000_000 | 4_000_000 | 5_000_000 | 6_000_000)
        || packets.len() > 1000
    {
        return Err(Error::from_reason("invalid central link batch"));
    }
    let results: Vec<_> = packets
        .into_iter()
        .map(|p| Outcome {
            id: p.id,
            state: p.state(tick, seed, loss_rate, offset),
        })
        .collect();
    serde_json::to_string(&results).map_err(|_| Error::from_reason("invalid central link result"))
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Device {
    id: String,
    disabled: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Outage {
    agent_id: String,
    started_tick: u64,
    until_tick: u64,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Environment {
    agents: Vec<Device>,
    outages: Vec<Outage>,
}

impl Environment {
    pub fn valid<'a>(&self, now: u64, ids: impl Iterator<Item = &'a str>) -> bool {
        let mut seen = HashSet::new();
        self.agents.iter().map(|a| a.id.as_str()).eq(ids)
            && self.outages.len() <= self.agents.len()
            && self.outages.iter().all(|o| {
                seen.insert(&o.agent_id)
                    && self.agents.iter().any(|a| a.id == o.agent_id)
                    && o.started_tick <= now
                    && now <= o.until_tick
                    && o.until_tick > o.started_tick
                    && o.until_tick - o.started_tick <= 1000
            })
    }

    pub fn channel(&self, tick: u64, seed: u32, loss_rate: f64, offset: u64) -> Channel<'_> {
        Channel {
            env: self,
            tick,
            seed,
            loss_rate,
            offset,
        }
    }
}

pub(crate) struct Channel<'a> {
    env: &'a Environment,
    tick: u64,
    seed: u32,
    loss_rate: f64,
    offset: u64,
}

impl Channel<'_> {
    // Fixed sensors have no device and are unaffected by device outages.
    pub fn state(&self, id: u64, agent: Option<&str>, due_tick: u64, expires_tick: u64) -> Transport {
        let unavailable = agent.is_some_and(|id| self.env.agents.iter().any(|a| a.id == id && a.disabled));
        let interrupted = agent.is_some_and(|id| self.env.outages.iter().any(|o| o.agent_id == id));
        Packet {
            id,
            due_tick,
            expires_tick,
            unavailable,
            interrupted,
        }
        .state(self.tick, self.seed, self.loss_rate, self.offset)
    }
}
