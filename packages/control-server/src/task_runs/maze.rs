//! Garden exploration is a task-run policy. World owns the pose, collisions,
//! action lifecycle and exit task. Only the operator can inspect the full scene.
use super::{now, scene};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::LazyLock};

pub(super) const GARDEN: &str = "garden-maze-v1";
pub(super) static TEMPLATE: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../control/schemas/garden-exploration.v1.json"
    ))
    .expect("garden exploration template")
});

const SIDE: usize = 9;
const COUNT: usize = SIDE * SIDE;
const NORTH: usize = SIDE / 2;
const SOUTH: usize = COUNT - 1 - NORTH;
const FOUNTAIN: usize = COUNT / 2;
const STEP: i32 = 15; // metres per half corridor
const SPEED: f64 = STEP as f64 / 2.0; // one quarter corridor per tick
const ORIGIN: i32 = 8;
const DIRECTIONS: [[i32; 2]; 4] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
type Point = [i32; 2]; // quarter-corridor coordinates, including in-flight poses
type Grid = [u8; COUNT]; // NESW openings at each junction

pub(super) fn enabled(run: &Value) -> bool {
    run["config"]["maze_mode"] == "explore"
}

pub(super) fn instructions() -> impl Iterator<Item = &'static str> {
    TEMPLATE["instructions"]
        .as_array()
        .expect("exploration steps")
        .iter()
        .map(|step| step.as_str().expect("exploration instruction"))
}

pub(super) fn next_actions(run: &Value) -> Value {
    let local = &run["maze_state"]["observation"];
    let next = if local["pending_action"].is_object() {
        "box_advance"
    } else if local["at_exit"] == true && local["exit_assigned"] == false {
        "box_assign_task"
    } else {
        "box_submit_action"
    };
    json!(["box_observe", next])
}

fn point(i: usize) -> Point {
    [(i % SIDE) as i32 * 4, (i / SIDE) as i32 * 4]
}
fn junction([x, y]: Point) -> Option<usize> {
    let inside = |n| (0..=4 * (SIDE as i32 - 1)).contains(&n) && n % 4 == 0;
    (inside(x) && inside(y)).then(|| (y as usize / 4) * SIDE + x as usize / 4)
}
fn offset([x, y]: Point, dir: usize, n: i32) -> Point {
    let [dx, dy] = DIRECTIONS[dir];
    [x + dx * n, y + dy * n]
}
fn neighbor(i: usize, dir: usize) -> Option<usize> {
    junction(offset(point(i), dir, 4))
}

// Seeded Kruskal tree. Fix the shuffle across platforms and Rust versions.
fn carve(random: &mut u64) -> Grid {
    let mut edges = Vec::new();
    for i in 0..COUNT {
        for dir in [1, 2] {
            if let Some(j) = neighbor(i, dir) {
                if i != FOUNTAIN && j != FOUNTAIN {
                    edges.push((i, dir, j));
                }
            }
        }
    }
    for i in (1..edges.len()).rev() {
        *random = random
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        edges.swap(i, ((*random >> 32) % (i + 1) as u64) as usize);
    }
    let mut grid = [0; COUNT];
    let mut component: [usize; COUNT] = std::array::from_fn(|i| i);
    for (i, dir, j) in edges {
        let (a, b) = (component[i], component[j]);
        if a == b {
            continue;
        }
        grid[i] |= 1 << dir;
        grid[j] |= 1 << ((dir + 2) % 4);
        for id in &mut component {
            if *id == b {
                *id = a;
            }
        }
    }
    grid
}

// Collapse adjacent walls into single World obstacles, preserving the
// central sundial and both garden gates. Each gap represents exactly one edge.
fn walls(base: &Value, grid: &Grid) -> Result<Vec<Value>> {
    let mut walls: Vec<_> = base["obstacles"]
        .as_array()
        .context("invalid_garden")?
        .iter()
        .filter(|o| {
            o["id"] == "fountain" || o["id"].as_str().is_some_and(|id| id.starts_with("border-"))
        })
        .cloned()
        .collect();
    for horizontal in [true, false] {
        for row in 0..SIDE - 1 {
            let closed = |i: usize| {
                if horizontal {
                    grid[row * SIDE + i] & 4 == 0
                } else {
                    grid[i * SIDE + row] & 2 == 0
                }
            };
            let mut i = 0;
            while i < SIDE {
                if !closed(i) {
                    i += 1;
                    continue;
                }
                let start = i;
                while i < SIDE && closed(i) {
                    i += 1;
                }
                let boundary = |n: usize| ORIGIN + (2 * n as i32 - 1) * STEP;
                let a = (boundary(start) - 4).max(4);
                let b = (boundary(i) + 4).min(252);
                let c = boundary(row + 1) - 4;
                let [x, y, w, h] = if horizontal {
                    [a, c, b - a, 8]
                } else {
                    [c, a, 8, b - a]
                };
                walls.push(json!({"id":format!("maze-hedge-{:02}",walls.len()),"x":x,"y":y,"w":w,"h":h,"height":4.8}));
            }
        }
    }
    Ok(walls)
}

// The tree gives each junction exactly one neighbor towards the north gate.
// This is used only for layout quality and final scoring, never to drive World.
fn towards_exit(grid: &Grid) -> [usize; COUNT] {
    let mut parent = [COUNT; COUNT];
    parent[NORTH] = NORTH;
    let mut stack = vec![NORTH];
    while let Some(i) = stack.pop() {
        for dir in 0..4 {
            if grid[i] & (1 << dir) == 0 {
                continue;
            }
            let j = neighbor(i, dir).expect("valid opening");
            if parent[j] == COUNT {
                parent[j] = i;
                stack.push(j);
            }
        }
    }
    parent
}

fn shortest(parent: &[usize; COUNT]) -> usize {
    let mut i = SOUTH;
    let mut length = 0;
    while i != NORTH {
        i = parent[i];
        length += 1;
    }
    length
}

pub(super) fn generate(seed: u64) -> Result<(Value, Value)> {
    let mut sc = scene(GARDEN)?;
    let mut random = seed;
    for _ in 0..256 {
        let grid = carve(&mut random);
        // Always offer a real first choice. Avoid almost straight crossings.
        if grid[SOUTH].count_ones() < 2 || shortest(&towards_exit(&grid)) < 16 {
            continue;
        }
        let obstacles = walls(&sc, &grid)?;
        if obstacles.len() > 64 {
            continue;
        }
        let mut exit = sc["tasks"]
            .as_array()
            .and_then(|tasks| tasks.iter().find(|t| t["id"] == "exit"))
            .context("invalid_garden")?
            .clone();
        exit["dependsOn"] = json!([]);
        sc["name"] = TEMPLATE["name"].clone();
        sc["obstacles"] = json!(obstacles);
        sc["tasks"] = json!([exit]);
        // Exactly two World ticks between successive half-grid samples.
        sc["agents"][0]["speed"] = json!(SPEED);
        let private = json!({"open":grid.as_slice(),"trail":[]});
        return Ok((sc, private));
    }
    bail!("maze_generation_failed")
}

fn moves(grid: &[Value], p: Point) -> Vec<Value> {
    let mut options = Vec::new();
    for dir in 0..4 {
        if let Some(i) = junction(p) {
            if grid[i].as_u64().unwrap_or(0) & (1 << dir) == 0 {
                continue;
            }
            options.push(json!({"bearingDeg":dir*90,"distanceM":2*STEP}));
        } else if junction(offset(p, dir, 2)).is_none() {
            // A half-step stops in the corridor. Only forward/back are legal.
            continue;
        }
        options.push(json!({"bearingDeg":dir*90,"distanceM":STEP}));
    }
    options
}

// Capture only actual World positions. Repeated snapshots during retries,
// observing, pauses and idle advances must not add to the travelled distance.
pub(super) fn record(run: &mut Value, world: &Value) -> Result<()> {
    let rover = &world["agents"][0];
    ensure!(rover["id"] == "rover-1", "invalid_maze_world");
    let x = rover["x"].as_f64().context("invalid_maze_world")?;
    let y = rover["y"].as_f64().context("invalid_maze_world")?;
    let cell = |v: f64| (v - ORIGIN as f64) / SPEED;
    let p = [cell(x).round() as i32, cell(y).round() as i32];
    let aligned = (p[0] as f64 - cell(x)).abs() < 1e-5 && (p[1] as f64 - cell(y)).abs() < 1e-5;
    let state = &mut run["maze_state"];
    if aligned {
        let trail = state["trail"]
            .as_array_mut()
            .context("invalid_maze_state")?;
        if trail.last() != Some(&json!(p)) {
            trail.push(json!(p));
        }
    }
    let active = world["actions"]
        .as_array()
        .context("invalid_maze_world")?
        .iter()
        .rev()
        .find(|a| matches!(a["status"].as_str(), Some("pending" | "accepted")));
    let at_exit = aligned && p == point(NORTH);
    let available = if aligned && active.is_none() && !at_exit {
        moves(state["open"].as_array().context("invalid_maze_state")?, p)
    } else {
        vec![]
    };
    state["observation"] = json!({
        "tick":world["tick"], "agent_id":rover["id"],
        "position":{"x":(x*100.0).round()/100.0, "y":(y*100.0).round()/100.0},
        "moves":available,"at_exit":at_exit,"exit_assigned":world["tasks"][0]["status"]=="active",
        "pending_action":active.map(|a|json!({"requestId":a["requestId"],"type":a["type"],"status":a["status"]}))
    });
    Ok(())
}

pub(super) fn check_command(run: &Value, name: &str, input: &Value) -> Result<()> {
    let obs = &run["maze_state"]["observation"];
    match name {
        "box_advance" | "box_resume_run" | "box_record_note" => return Ok(()),
        "box_assign_task" | "box_submit_action" => {}
        _ => bail!("maze_tool_not_allowed"),
    }
    ensure!(
        input["agent_id"] == "rover-1" && obs.is_object(),
        "invalid_maze_agent"
    );
    ensure!(obs["pending_action"].is_null(), "maze_action_pending");
    let action = &input["action"];
    if name == "box_assign_task" {
        ensure!(
            input["task_id"] == "exit" && obs["at_exit"] == true && obs["exit_assigned"] == false,
            "maze_exit_not_ready"
        );
    } else {
        ensure!(
            action["targetTick"].as_u64() == obs["tick"].as_u64().map(|n| n + 1)
                && action["expiresTick"].as_u64() >= action["targetTick"].as_u64(),
            "invalid_maze_tick"
        );
        match action["type"].as_str() {
            Some("move") => {
                let d = &action["direction"];
                ensure!(
                    obs["moves"]
                        .as_array()
                        .is_some_and(|moves| moves
                            .iter()
                            .any(|m| m["bearingDeg"].as_f64() == d["bearingDeg"].as_f64()
                                && m["distanceM"].as_f64() == d["distanceM"].as_f64())),
                    "maze_move_not_available"
                );
            }
            Some("work_task") => ensure!(
                obs["exit_assigned"] == true
                    && obs["at_exit"] == true
                    && action["taskId"] == "exit"
                    && action.get("operation").is_none(),
                "maze_exit_not_ready"
            ),
            _ => bail!("maze_action_not_allowed"),
        }
    }
    Ok(())
}

pub(super) fn finish(run: &mut Value) -> Result<()> {
    if !enabled(run) || run["maze_score"].is_object() {
        return Ok(());
    }
    let state = &run["maze_state"];
    let grid: Grid = serde_json::from_value::<Vec<u8>>(state["open"].clone())?
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid_maze_state"))?;
    let trail: Vec<Point> = serde_json::from_value(state["trail"].clone())?;
    let parent = towards_exit(&grid);
    let optimum = shortest(&parent) * 4;
    let steps = trail.len().saturating_sub(1);
    let mut traversed = HashSet::new();
    let mut wrong_turns = 0;
    let mut dead_ends = HashSet::new();
    for edge in trail.windows(2) {
        let (a, b) = (edge[0], edge[1]);
        if !traversed.insert((a.min(b), a.max(b))) {
            continue;
        }
        if let Some(i) = junction(a) {
            let next = [a[0] + 4 * (b[0] - a[0]), a[1] + 4 * (b[1] - a[1])];
            if (grid[i].count_ones() >= 3 || i == SOUTH) && point(parent[i]) != next {
                wrong_turns += 1;
            }
        }
        if let Some(i) = junction(b) {
            if i != NORTH && grid[i].count_ones() == 1 {
                dead_ends.insert(i);
            }
        }
    }
    let backtracks = trail.windows(3).filter(|p| p[0] == p[2]).count();
    let success = run["result"]["success"] == true;
    run["maze_score"] = json!({
        "wrong_turns":wrong_turns, "backtracks":backtracks,"dead_ends":dead_ends.len(),
        "distance_m":steps as f64*SPEED, "repeated_distance_m":(steps-traversed.len()) as f64*SPEED,
        "shortest_distance_m":optimum as f64*SPEED,
        "efficiency":if success && steps>0 {optimum as f64 / steps as f64} else {0.0},
        "elapsed_ticks":run["tick"], "elapsed_seconds":now().saturating_sub(run["created_at"].as_u64().unwrap_or(0))
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layouts_are_connected_trees_with_exactly_the_rendered_openings() -> Result<()> {
        for seed in (0..256).chain([660, 1859, u32::MAX as u64]) {
            let (sc, state) = generate(seed)?;
            let grid: Grid = serde_json::from_value::<Vec<u8>>(state["open"].clone())?
                .try_into()
                .unwrap();
            let walls = sc["obstacles"].as_array().unwrap();
            let parent = towards_exit(&grid);
            assert!(walls.len() <= 64 && grid[SOUTH].count_ones() >= 2);
            assert_eq!(grid[FOUNTAIN], 0);
            assert_eq!(parent.iter().filter(|&&p| p == COUNT).count(), 1);
            assert_eq!(
                grid.iter().map(|n| n.count_ones()).sum::<u32>(),
                2 * (COUNT - 2) as u32
            );
            assert!(shortest(&parent) >= 16);
            for (i, mask) in grid.iter().enumerate() {
                for dir in 0..4 {
                    let open = mask & (1 << dir) != 0;
                    if let Some(j) = neighbor(i, dir) {
                        assert_eq!(open, grid[j] & (1 << ((dir + 2) % 4)) != 0);
                        let [x, y] =
                            offset(point(i), dir, 2).map(|v| (ORIGIN + v * STEP / 2) as u64);
                        let blocked = walls.iter().any(|w| {
                            let left = w["x"].as_u64().unwrap();
                            let top = w["y"].as_u64().unwrap();
                            x >= left
                                && y >= top
                                && x <= left + w["w"].as_u64().unwrap()
                                && y <= top + w["h"].as_u64().unwrap()
                        });
                        assert_ne!(open, blocked, "seed {seed}, cell {i} direction {dir}");
                    } else {
                        assert!(!open);
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn scoring_is_independent_of_retries_and_counts_partial_moves() -> Result<()> {
        let (_, state) = generate(42)?;
        let mut run = json!({"config":{"maze_mode":"explore"},"maze_state":state,"created_at":now(),"tick":1});
        let snapshot = json!({"agents":[{"x":128,"y":240.5,"id":"rover-1"}],
            "tasks":[{"status":"ready"}],"actions":[{"status":"accepted","type":"move"}],"tick":1});
        let mut initial = snapshot.clone();
        initial["agents"][0]["y"] = json!(248);
        initial["actions"] = json!([]);
        initial["tick"] = json!(0);
        record(&mut run, &initial)?;
        record(&mut run, &snapshot)?;
        record(&mut run, &snapshot)?;
        assert!(run.get("maze_score").is_none());
        assert_eq!(run["maze_state"]["observation"]["moves"], json!([]));
        finish(&mut run)?;
        assert_eq!(run["maze_score"]["distance_m"], 7.5);
        assert_eq!(run["maze_score"]["repeated_distance_m"], 0.0);
        assert_eq!(run["maze_score"]["efficiency"], 0.0);
        Ok(())
    }

    #[test]
    fn successful_direct_route_scores_full_efficiency() -> Result<()> {
        let (_, mut state) = generate(123)?;
        let grid: Grid = serde_json::from_value::<Vec<u8>>(state["open"].clone())?
            .try_into()
            .unwrap();
        let parent = towards_exit(&grid);
        let mut at = SOUTH;
        let mut trail = vec![point(at)];
        while at != NORTH {
            let dir = (0..4)
                .find(|&d| neighbor(at, d) == Some(parent[at]))
                .unwrap();
            for n in 1..=4 {
                trail.push(offset(point(at), dir, n));
            }
            at = parent[at];
        }
        state["trail"] = json!(trail);
        let mut run = json!({"config":{"maze_mode":"explore"},"maze_state":state,"result":{"success":true},"created_at":now()});
        finish(&mut run)?;
        let score = &run["maze_score"];
        assert_eq!(score["efficiency"], 1.0);
        assert_eq!(score["wrong_turns"], 0);
        assert_eq!(score["backtracks"], 0);
        assert_eq!(score["repeated_distance_m"], 0.0);
        Ok(())
    }
}
