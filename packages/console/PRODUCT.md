# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Product Purpose

3DBox supports multi-agent simulation, task execution, observations and replay. The approved scene builder lets users import Blender GLB assets or complete scene hierarchies, preview incremental source updates, reuse object templates, place simulation objects, configure tasks, save scenes and start reproducible trials.

## Operating Context

The React and Three.js Console supports browser simulation and connected World services. Scene editing extends the existing Console. The accepted layout has assets and an object tree on the left, a central viewport, properties on the right and validation below. See docs/scene-builder-design.md for the implementation boundary.

## Capabilities and Constraints

Keep scene drafts separate from running state. Import previews are staged until applied; source updates retain browser task references and semantic configuration, default to local edits on conflicts and block deletion of referenced objects. Preserve old scenes and replays. The first stage uses the existing flat-map simulation and simplified obstacle geometry. Paused flat worlds now support guarded static rectangle transactions with preview, revision checks, replanning, rollback and historical replay. Construction, heightfields, water domains, device shape and task graph edits remain outside that scope. Realistic camera rendering and arbitrary edits to an active World are later stages.

Object templates capture fixed snapshots of selected subtrees, assets and optional internally linked tasks. Placement creates independent groups and remaps references. Local and shared template libraries retain immutable content versions; portable template files carry their models. Existing scene instances survive library removal and source changes.

Published scene revisions can launch managed Runner experiments through Control. Launch selects a fixed version, preserves request identity on retry and leaves the editing draft separate. Run records show the scene and World digests; live observation and versioned replay restore the fixed presentation. Custom releases currently use one planner coordinator without additional fault injection. Shared access still follows the Console administrator identity.

The workbench Experiment menu exposes static obstacle editing for administrators and local runs. Changes stay in the current run, preserve the fixed release and draft, and update physics and observations before publication. Existing model translations follow their geometry; resizing uses live collision proxies. Read-only observers cannot edit.

The Agent × model leaderboard compares fixed candidate configurations in batches across three immutable evaluation suites. Rankings, matrices, candidate identities and per-trial scores can be read without logging in; the default suite has existing results. Public responses omit integration identities, arbitrary execution settings and tool events. Registration, batch creation, platform retries and run/replay access require administrator login. Scoped MCP clients claim trials; completed batches with consistent runtime evidence receive server-calculated composite ranks (acceptance 60, progress 10, elapsed time 15, simulation steps 10 and tool efficiency 5), visible formulas and per-trial breakdowns, with exact score ties, aligned-seed comparisons and retained platform retry history. Candidate identity, model configuration and model usage are client-reported. Token usage and unknown costs do not affect scoring. Reported protocol incompatibilities retain log fingerprints and actual outcomes but receive no execution rank; default to execution batches. Historical results use the same current formula without changing raw runs. Results cover the fixed suites without a cross-suite overall score. See [docs/leaderboard.md](../../docs/leaderboard.md).

## Brand Commitments

Preserve the existing Console identity, Chinese interface, Phosphor icons and established dark workspace surfaces.

The Console also has an indoor drone training entry for the bundled Blender hall. Four fixed courses use a separate versioned kinematic 3D profile in World, with authoritative gate scoring, continuous simplified collision, keyboard flight, baseline demonstrations and portable training replay. An editor stages gate order, pose, openings and flight parameters in a local draft, rebuilds visible equipment and collision together, and applies a new session. Authenticated administrators can save immutable course versions and launch a fixed version, with optimistic conflicts and portable course JSON. Newly started authenticated sessions save server history and resumable checkpoints in the existing data volume; the history list supports replay, export, guarded deletion and recovery paused under renewed credentials. Browser refresh restores the selected server attempt or replay position without storing controller tokens. Guest sessions remain temporary. Manual, baseline and mixed attempts are labeled separately. Scene projects can now configure static start/gate/finish references, gate center offsets, flight parameters and boundaries, launch a fixed snapshot and export portable training bundles with their models. Blender updates preserve reference identities and block referenced deletion; existing course versions and replay retain their original scene. The training preview and runtime replace referenced gate artwork with standard hollow equipment and use suspended, yaw-oriented obstacle boxes. Saving a scene course uploads its model assets before saving the immutable version. Replay now offers bounded collision clips, quarter to double speed, contact markers and an optional read-only reference trajectory generated from the exact course and engine fingerprints. Solid recorded and dashed reference paths, a time-aligned reference sphere and explicitly labeled same-time position distance support inspection without changing results. Missing or mismatched engine identity and unavailable references leave replay usable. Training still remains separate from the legacy task lifecycle, native rigid-body backend and leaderboard. See docs/drone-training.md and docs/drone-training-todo.md.
