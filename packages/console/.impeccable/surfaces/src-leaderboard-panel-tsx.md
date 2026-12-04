---
version: 1
slug: "src-leaderboard-panel-tsx"
primary_target: "src/leaderboard-panel.tsx"
related_targets: ["src/leaderboard.css","src/mission-control.tsx"]
---

# Leaderboard

Mode: Operate. Extend the existing Console experiment tools. The user approved the internal evaluation design and asked to implement it.

Audience: developers comparing fixed Agent and model configurations on the same simulation task. The main action is to register candidates, create a fixed batch and inspect authoritative outcomes. Existing Chinese labels, dark surfaces and Phosphor icons remain authoritative.

## Direction contract

THESIS: A dense comparison table connects each reported result to the actual simulation run and evidence.

OWN-WORLD: Preserve the Console's blue grey dark workspace, system type, compact native controls and restrained periwinkle actions. State colors carry pass, failure and platform error meanings.

STORY: Select a suite and batch, read verified composite scores, five component scores, formulas, pass rates and sample counts, compare identical seeds, then inspect tool history and 3D replay.

FIRST VIEWPORT: Title and create actions above suite and batch filters; three tabs lead to ranking, matrix and batch list. Ranking is a table with stable official ranks and separate efficiency sorting. Empty state explains registration. Forms expand inline.

FORM: User-approved table-first structure, inside the existing experiment dialog. No replacement visual world; seed: none (unavailable).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

Scope: immutable candidates, three fixed suites, idempotent batches and MCP work, authoritative composite ranking and formula disclosure, 2–4 candidate comparisons, runtime consistency, explicit usage provenance, audited platform retries and replay links. All actual data comes from Control and World. No synthetic rankings or model calls.

States: anonymous read-only rankings, empty, loading, error with recovery, queued/running batch, complete ranked batch, missing model usage, platform failure, and narrow viewport tables with contained horizontal scrolling. Anonymous visitors can filter, compare and inspect per-trial scores without a login redirect. Login is explicit for management and replay. Public responses expose display identities and fingerprints, never integration identities or arbitrary execution settings. Default to a suite with existing execution batches. Protocol checks retain actual failed attempts and administrator-reported evidence fingerprints, show incompatibility explicitly and receive no execution rank.

Verification: real World/Control integration, browser interaction, desktop 1440 and mobile 390 captures. This is an ordinary extension; preserve incumbent design files and document the implemented feature in docs/leaderboard.md.
