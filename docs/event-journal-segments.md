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

## Reading an archive in a single pass

`GET /event-journals/{sessionId}/replay?archive=1` requires the session
administrator credential. It reads revisions from 0 through the committed
boundary captured at the start of the request. An optional `through=N`
selects an earlier endpoint. Omit `limit` and `after`. The default camera
mode renders every frame. Use `camera=sampled` to follow the live sampling
intervals and geometry changes, or `camera=0` to omit derived images.

The server stages the encoded records in an anonymous temporary file. It
checks all committed segment links and event sequences, plus the requested
world snapshots, before sending any records. Up to four downloads may be
in flight per World instance. Further requests receive `429 archive_busy`.
The wire limit is 5,000 frames and 52 MiB including the envelopes and
journal metadata. The final replay artifact still has a 50 MiB limit.

The response uses `application/x-ndjson`. Each UTF-8 line contains a
`revision`, `world` and optionally `cameraFrames`. The last line has
`type: "end"`, `frameCount`, `through` and the usual journal metadata.
Clients must check consecutive revisions, session ID, frame count, final
revision and a clean end of stream before publishing a replay. Ordinary
JSON pagination remains available without `archive=1`. Console and Control
also accept a first JSON page returned by older servers.

For repeated page reads on a live journal, World keeps up to 80 verified
full-frame positions and their preceding event counts and digests. A
position can be reused only under the same committed journal head. The
reader still checks every record link, revision and event sequence through
that boundary. Advancing the journal invalidates the prior positions.
Opening a closed journal starts a fresh verification.

## Consistency and storage limits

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
