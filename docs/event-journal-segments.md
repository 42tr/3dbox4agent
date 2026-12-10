# Local event journal segments

A journal begins at `<session-id>.jsonl`. Existing version 1 event journals
and version 2 snapshot journals still read without conversion. Forking still
requires the runtime fingerprint expected by the World server, so an older
journal may replay but not fork under the updated runtime. New writers
keep the same record format and roll over before a record would cross the
64 MiB segment boundary. Numbered continuations use
`<session-id>.jsonl.00000001`, `<session-id>.jsonl.00000002`, and so on. Keep
the base file and all numbered continuations together when copying or
restoring a journal.

Records, event sequences, and replay revisions remain continuous across
segments. The first record in each continuation links to the previous
segment's last record. The writer syncs the continuation's first record
before publishing its final name, then syncs the containing directory. This
requires a local filesystem with hard-link and directory fsync support.
Temporary files left by an abrupt process exit are not read. Readers reject
gaps followed by another numbered segment, broken hashes, and incomplete
non-final segments. They can read the verified prefix of a final segment
with an unterminated record and report `partialTail: true`. Complete invalid
records are corruption. Without an external inventory, loss of the entire
suffix of a journal cannot be distinguished from a journal that stopped
at the remaining prefix.

There is no 64 MiB aggregate journal cap. A single record still must fit in
one segment (`journal_record_too_large`, 413). Snapshot and replay page
limits remain in force. Exhausted storage or quota is
`journal_storage_full` (507), other filesystem failures are
`journal_io_error` (503), and a segment oversized on disk reports
`journal_segment_too_large` (500). An append failure leaves the writer
unhealthy and later appends fail with `journal_unavailable`. A failed write
to an existing segment is truncated back to its prior length when storage
permits. If cleanup itself fails, readers may see a torn tail or a complete
record from an unacknowledged append. HTTP mutations still stop the session
and retain the compatible `503 journal_write_failed` error; the additional
`journalFailure` object distinguishes the underlying code and status.
Recovery here means reading and replaying the saved prefix, not resuming
writes to an existing session.

Reads check the hash chain from the start on each request and hold at most
one raw segment at a time, in addition to the requested results. Long
journals can therefore increase read latency and disk usage. The World
retention sweeper treats the base and numbered continuations as one unit,
uses the newest segment modification time, and skips active journals. It
also removes expired orphan continuations. Crash-left temporary files still
need separate operational cleanup; do not remove files from active journals.
