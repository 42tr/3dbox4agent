//! Overlapping writes and synchronous flushes of separate files contend on
//! macOS. Let concurrent writers finish their writes together, then each
//! thread flushes its own file. Never share an acknowledgement or file lock.
//! A lone writer does not wait. If another file is slow, fall back to the
//! ordinary interleaving after a bounded wait in each phase.
use std::{
    fs::File,
    io::{self, Write},
    sync::{Condvar, LazyLock, Mutex},
    time::Duration,
};

const MAX_WAIT: Duration = Duration::from_millis(20);

#[derive(Default)]
struct Phase {
    active: usize,
    generation: u64,
}
impl Phase {
    fn leave(&mut self, next: &Condvar) {
        self.active -= 1;
        if self.active == 0 {
            self.generation = self.generation.wrapping_add(1);
            next.notify_all();
        }
    }
}

#[derive(Default)]
struct State {
    writes: Phase,
    flushes: Phase,
}
#[derive(Default)]
struct Group {
    state: Mutex<State>,
    next: Condvar,
}
struct Member<'a> {
    group: &'a Group,
    flushing: bool,
}

impl Group {
    fn writer(&self) -> Member<'_> {
        let mut state = self.state.lock().unwrap();
        state.writes.active += 1;
        if state.flushes.active > 0 {
            let generation = state.flushes.generation;
            let _wait = self
                .next
                .wait_timeout_while(state, MAX_WAIT, |s| s.flushes.generation == generation)
                .unwrap();
        }
        Member {
            group: self,
            flushing: false,
        }
    }
}
impl Member<'_> {
    fn start_flush(&mut self) {
        let mut state = self.group.state.lock().unwrap();
        state.writes.leave(&self.group.next);
        if state.writes.active > 0 {
            let generation = state.writes.generation;
            state = self
                .group
                .next
                .wait_timeout_while(state, MAX_WAIT, |s| s.writes.generation == generation)
                .unwrap()
                .0;
        }
        state.flushes.active += 1;
        self.flushing = true;
    }
}
// A write error must also wake writers waiting to start their flush.
impl Drop for Member<'_> {
    fn drop(&mut self) {
        let mut state = self.group.state.lock().unwrap();
        if self.flushing {
            state.flushes.leave(&self.group.next);
        } else {
            state.writes.leave(&self.group.next);
        }
    }
}

pub(super) fn append(file: &mut File, bytes: &[u8]) -> io::Result<()> {
    static WRITERS: LazyLock<Group> = LazyLock::new(Group::default);
    let mut member = WRITERS.writer();
    file.write_all(bytes)?;
    member.start_flush();
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Seek};
    #[test]
    fn every_file_gets_its_own_records_and_its_own_write_result() {
        let read_only = tempfile::NamedTempFile::new().unwrap();
        let mut closed = File::open(read_only.path()).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                assert!(append(&mut closed, b"invalid").is_err());
            });
            for id in 0..8 {
                scope.spawn(move || {
                    let mut file = tempfile::tempfile().unwrap();
                    for index in 0..4 {
                        append(&mut file, &[id, index]).unwrap();
                    }
                    file.rewind().unwrap();
                    let mut data = Vec::new();
                    file.read_to_end(&mut data).unwrap();
                    assert_eq!(data, [id, 0, id, 1, id, 2, id, 3]);
                });
            }
        });
    }
}
