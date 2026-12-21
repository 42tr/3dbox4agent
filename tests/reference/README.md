# Service reference fixtures

The Node factories and worker processes here exercise older in-process tests,
including injected I/O faults and SDK compatibility, and provide the baseline
for `scripts/benchmark-backend.js`. They are excluded from production images.
CLI entry points and the integration suite in `tests/backend-contracts.js`
start the Rust executable in `packages/backend`.

For a behavior change, implement it in Rust and add a Rust or HTTP test. Use
the historical implementation here for comparison when reproducing a legacy issue.
