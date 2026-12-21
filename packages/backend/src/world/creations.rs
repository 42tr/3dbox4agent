//! Deduplicate creation attempts without retaining credentials after retirement.
use super::{Bytes, World};
use crate::common::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
};
use tokio::sync::watch;

pub(super) type Key = [u8; 32];
type Reply = watch::Receiver<Option<Api<Bytes>>>;

#[derive(Default)]
pub(super) struct Creations {
    active: HashMap<Key, Receipt>,
    // A legacy key must stay fenced for the process lifetime. A closed entry
    // holds only the two digests, never the token or initial snapshot. Only
    // active receipts (at most 128 per class) need a scan during retirement.
    closed: HashMap<Key, Key>,
    expiry: BinaryHeap<Reverse<(u64, Key)>>,
}

struct Receipt {
    signature: Key,
    expires: Option<u64>,
    session: Option<String>,
    result: Reply,
}

impl Creations {
    pub(super) fn attach(&mut self, key: Key, id: &str) {
        if let Some(entry) = self.active.get_mut(&key) {
            entry.session = Some(id.to_owned());
        }
    }

    pub(super) fn retire(&mut self, id: &str) {
        for (key, receipt) in self
            .active
            .extract_if(|_, r| r.session.as_deref() == Some(id))
        {
            self.closed.insert(key, receipt.signature);
            if let Some(t) = receipt.expires {
                self.expiry.push(Reverse((t, key)));
            }
        }
    }

    pub(super) fn prune(&mut self, time: u64) {
        // A creation in progress still owns its key. Its completion must
        // never attach a session to or discard a newer request for that key.
        self.active
            .retain(|_, r| r.session.is_none() || r.expires.is_none_or(|t| t > time));
        while let Some(&Reverse((t, key))) = self.expiry.peek() {
            if t > time {
                break;
            }
            self.expiry.pop();
            self.closed.remove(&key);
        }
    }

    fn prior(&self, key: Key, signature: Key) -> Api<Option<Reply>> {
        if let Some(r) = self.active.get(&key) {
            if r.signature != signature {
                return Err(conflict("creation_key_conflict"));
            }
            return Ok(Some(r.result.clone()));
        }
        if let Some(previous) = self.closed.get(&key) {
            return Err(if *previous == signature {
                err(404, "session_not_found")
            } else {
                conflict("creation_key_conflict")
            });
        }
        Ok(None)
    }
}

impl World {
    pub(super) async fn create(&self, input: Value, replay_only: bool) -> Api<Bytes> {
        if input.get("creationKey").is_none() && input.get("creationExpiresAt").is_none() {
            if replay_only {
                return Err(conflict("creation_receipt_unavailable"));
            }
            let slot = self.reserve()?;
            let world = self.clone();
            return self
                .0
                .workers
                .run(move || world.make(&input, None, slot))
                .await;
        }
        let key = s(&input["creationKey"]);
        if !hex_id(key) {
            return Err(bad("invalid_creation_key"));
        }
        let key: Key = Sha256::digest(key).into();
        let time = now();
        let expires = if let Some(t) = input.get("creationExpiresAt") {
            let t = t
                .as_u64()
                .filter(|&n| n <= time + 3600000)
                .ok_or_else(|| bad("invalid_creation_expiry"))?;
            if t <= time {
                return Err(conflict("creation_key_expired"));
            }
            Some(t)
        } else {
            None
        };
        let signature: Key = Sha256::digest(encode(&input)).into();
        let mut rx = {
            let mut registry = self.registry();
            let reg = &mut registry.creations;
            reg.prune(time);
            if let Some(rx) = reg.prior(key, signature)? {
                rx
            } else {
                if replay_only {
                    return Err(conflict("creation_receipt_unavailable"));
                }
                if reg
                    .active
                    .values()
                    .filter(|e| e.expires.is_some() == expires.is_some())
                    .count()
                    >= 128
                {
                    return Err(err(429, "creation_registry_full"));
                }
                let slot = self.reserve()?;
                let (tx, rx) = watch::channel(None);
                reg.active.insert(
                    key,
                    Receipt {
                        signature,
                        expires,
                        session: None,
                        result: rx.clone(),
                    },
                );
                let world = self.clone();
                // Survive a dropped HTTP request so retrying the same key can
                // retrieve the exact credential and initial revision.
                tokio::spawn(async move {
                    let job = world.clone();
                    let result = world
                        .0
                        .workers
                        .run(move || job.make(&input, Some(key), slot))
                        .await;
                    if result.is_err() {
                        world.registry().creations.active.remove(&key);
                    }
                    tx.send_replace(Some(result));
                });
                rx
            }
        };
        let result = rx
            .wait_for(Option::is_some)
            .await
            .map_err(internal)?
            .clone();
        result.ok_or_else(|| err(503, "creation_failed"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retirement_drops_credentials_and_prunes_only_expiring_fences() {
        let mut table = Creations::default();
        for i in 0..=255 {
            let (writer, result) = watch::channel(Some(Ok(Bytes::from_static(b"secret"))));
            let key = [i; 32];
            table.active.insert(
                key,
                Receipt {
                    signature: [42; 32],
                    expires: (i > 0).then_some(u64::from(i)),
                    session: None,
                    result,
                },
            );
            table.attach(key, "session");
            table.retire("session");
            assert!(writer.is_closed());
            assert_eq!(table.prior(key, [42; 32]).unwrap_err().0, 404);
            assert_eq!(table.prior(key, [41; 32]).unwrap_err().0, 409);
        }
        assert!(table.active.is_empty());
        table.prune(120);
        assert_eq!(table.closed.len(), 136);
        assert!(table.prior([120; 32], [42; 32]).unwrap().is_none());
        assert!(table.prior([121; 32], [42; 32]).is_err());
        table.prune(u64::MAX);
        assert_eq!(table.closed.len(), 1);
        assert!(table.prior([0; 32], [42; 32]).is_err());
        assert!(table.expiry.is_empty());
    }
}
