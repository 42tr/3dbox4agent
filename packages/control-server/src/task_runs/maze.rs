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

// Six border walls and the fountain leave room for 57 merged hedge runs.
// Keep the original 9x9 shuffle and geometry for saved runs and older clients.
#[derive(serde::Deserialize)]
pub(super) struct Difficulty {
    pub id: String,
    name: String,
    side: usize,
    pub invitation_ticks: u64,
}

pub(super) static LEVELS: LazyLock<Vec<Difficulty>> = LazyLock::new(|| {
    serde_json::from_value(TEMPLATE["difficulties"].clone()).expect("garden difficulties")
});

pub(super) fn difficulty(id: Option<&str>) -> Result<&'static Difficulty> {
    LEVELS
        .iter()
        .find(|level| level.id == id.unwrap_or("easy"))
        .context("invalid_maze_config")
}

const ORIGIN: i32 = 8;
// Keep the seeded junctions unchanged. The last six metres run through the
// opening in the north hedge (y=4..6), leaving the entire rover outside.
const GATE_X: i32 = 128;
const EXIT_Y: i32 = 2;
pub(super) const EXIT_DISTANCE: i32 = ORIGIN - EXIT_Y;
const DIRECTIONS: [[i32; 2]; 4] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
type Point = [i32; 2]; // quarter-corridor coordinates, including in-flight poses
type Grid = Vec<u8>; // NESW openings at each junction

pub(super) fn run_level(run: &Value) -> Result<&'static Difficulty> {
    difficulty(run["config"]["maze_difficulty"].as_str())
}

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

fn offset([x, y]: Point, dir: usize, n: i32) -> Point {
    let [dx, dy] = DIRECTIONS[dir];
    [x + dx * n, y + dy * n]
}

// Fix the shuffle across platforms and Rust versions.
fn draw(random: &mut u64, limit: usize) -> usize {
    *random = random
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407);
    ((*random >> 32) % limit as u64) as usize
}

impl Difficulty {
    fn count(&self) -> usize {
        self.side * self.side
    }
    fn north(&self) -> usize {
        self.side / 2
    }
    fn south(&self) -> usize {
        self.count() - 1 - self.north()
    }
    fn fountain(&self) -> usize {
        self.count() / 2
    }
    // All boards span the same 240 metres between the outer junctions.
    pub(super) fn half(&self) -> i32 {
        120 / (self.side as i32 - 1)
    }
    fn speed(&self) -> f64 {
        self.half() as f64 / 2.0
    }

    pub(super) fn description(&self) -> String {
        format!(
            "{}难度，{}×{} 格。走一整格为 {} 米，半格为 {} 米。",
            self.name,
            self.side,
            self.side,
            self.half() * 2,
            self.half()
        )
    }

    fn point(&self, i: usize) -> Point {
        [(i % self.side) as i32 * 4, (i / self.side) as i32 * 4]
    }
    fn junction(&self, [x, y]: Point) -> Option<usize> {
        let inside = |n| (0..=4 * (self.side as i32 - 1)).contains(&n) && n % 4 == 0;
        (inside(x) && inside(y)).then(|| (y as usize / 4) * self.side + x as usize / 4)
    }
    fn neighbor(&self, i: usize, dir: usize) -> Option<usize> {
        self.junction(offset(self.point(i), dir, 4))
    }

    fn carve(&self, random: &mut u64) -> Grid {
        let mut edges = Vec::new();
        for i in 0..self.count() {
            for dir in [1, 2] {
                if let Some(j) = self.neighbor(i, dir) {
                    if i != self.fountain() && j != self.fountain() {
                        edges.push((i, dir, j, 0));
                    }
                }
            }
        }
        for i in (1..edges.len()).rev() {
            edges.swap(i, draw(random, i + 1));
        }
        if self.side > 9 {
            // A uniform shuffle on dense grids creates hundreds of short hedges.
            // Stagger the boundary between horizontal and vertical lanes so
            // neither orientation dominates. Keep the shuffled order for ties.
            let third = self.side / 3;
            let cut = [0; 3].map(|_| third + draw(random, third + 1));
            let vertical = draw(random, 2) == 0;
            let lane = |i: usize| {
                let section = (i % self.side) * 3 / self.side;
                vertical ^ (i / self.side < cut[section])
            };
            for (i, dir, j, priority) in &mut edges {
                let along = lane(*i) == (*dir == 2) && lane(*j) == (*dir == 2);
                if along && (self.side == 21 || draw(random, 10) != 0) {
                    *priority = 0;
                } else {
                    // A few connections at lane ends merge adjacent walls.
                    let across = if *dir == 2 { [1, 3] } else { [0, 2] };
                    let end = across
                        .into_iter()
                        .any(|d| self.neighbor(*i, d).is_none_or(|k| lane(k) != lane(*i)));
                    *priority = if end && draw(random, 10) == 0 { 1 } else { 2 };
                }
            }
            edges.sort_by_key(|edge| edge.3);
        }

        // Kruskal's algorithm still considers every edge, so there is a
        // unique path between every pair of cells outside the fountain.
        fn root(components: &mut [usize], mut i: usize) -> usize {
            while components[i] != i {
                components[i] = components[components[i]];
                i = components[i];
            }
            i
        }
        let mut grid = vec![0; self.count()];
        let mut component: Vec<_> = (0..self.count()).collect();
        for (i, dir, j, _) in edges {
            let (a, b) = (root(&mut component, i), root(&mut component, j));
            if a != b {
                grid[i] |= 1 << dir;
                grid[j] |= 1 << ((dir + 2) % 4);
                component[b] = a;
            }
        }
        grid
    }

    // Collapse adjacent walls into single World obstacles, preserving the
    // central sundial and both garden gates. Each gap represents exactly one edge.
    fn walls(&self, base: &Value, grid: &Grid) -> Result<Vec<Value>> {
        let mut walls: Vec<_> = base["obstacles"]
            .as_array()
            .context("invalid_garden")?
            .iter()
            .filter(|o| {
                o["id"] == "fountain"
                    || o["id"].as_str().is_some_and(|id| id.starts_with("border-"))
            })
            .cloned()
            .collect();
        for wall in &mut walls {
            if matches!(wall["id"].as_str(), Some("border-01" | "border-02")) {
                wall["y"] = json!(4);
                wall["h"] = json!(2);
            }
        }
        let radius = (self.half() + 2) / 4;
        for horizontal in [true, false] {
            for row in 0..self.side - 1 {
                let closed = |i: usize| {
                    if horizontal {
                        grid[row * self.side + i] & 4 == 0
                    } else {
                        grid[i * self.side + row] & 2 == 0
                    }
                };
                let mut i = 0;
                while i < self.side {
                    if !closed(i) {
                        i += 1;
                        continue;
                    }
                    let start = i;
                    while i < self.side && closed(i) {
                        i += 1;
                    }
                    let boundary = |n: usize| ORIGIN + (2 * n as i32 - 1) * self.half();
                    let a = (boundary(start) - radius).max(4);
                    let b = (boundary(i) + radius).min(252);
                    let c = boundary(row + 1) - radius;
                    let [x, y, w, h] = if horizontal {
                        [a, c, b - a, 2 * radius]
                    } else {
                        [c, a, 2 * radius, b - a]
                    };
                    walls.push(json!({"id":format!("maze-hedge-{:02}",walls.len()),"x":x,"y":y,"w":w,"h":h,"height":4.8}));
                }
            }
        }
        Ok(walls)
    }

    // The tree gives each junction exactly one neighbor towards the north gate.
    // This is used only for layout quality and final scoring, never to drive World.
    fn towards_exit(&self, grid: &[u8]) -> Vec<usize> {
        let mut parent = vec![self.count(); self.count()];
        parent[self.north()] = self.north();
        let mut stack = vec![self.north()];
        while let Some(i) = stack.pop() {
            for dir in 0..4 {
                if grid[i] & (1 << dir) == 0 {
                    continue;
                }
                let j = self.neighbor(i, dir).expect("valid opening");
                if parent[j] == self.count() {
                    parent[j] = i;
                    stack.push(j);
                }
            }
        }
        parent
    }

    fn path_stats(&self, grid: &[u8], parent: &[usize]) -> (usize, usize) {
        let mut i = self.south();
        let (mut length, mut choices) = (0, 0);
        while i != self.north() {
            choices += usize::from(grid[i].count_ones() >= 3);
            i = parent[i];
            length += 1;
        }
        (length, choices)
    }

    fn suitable(&self, grid: &[u8]) -> bool {
        if grid[self.south()].count_ones() < 2 {
            return false;
        }
        let (length, choices) = self.path_stats(grid, &self.towards_exit(grid));
        let forks = grid.iter().filter(|m| m.count_ones() >= 3).count();
        match self.side {
            9 => length >= 16,
            13 => (40..=60).contains(&length) && forks >= 24 && choices >= 8,
            21 => length >= 104 && forks >= 40 && choices >= 16,
            _ => false,
        }
    }

    pub(super) fn generate(&self, seed: u64) -> Result<(Value, Value)> {
        let mut sc = scene(GARDEN)?;
        let mut random = seed;
        for _ in 0..512 {
            let grid = self.carve(&mut random);
            // Always offer a real first choice. Avoid almost straight crossings.
            if !self.suitable(&grid) {
                continue;
            }
            let obstacles = self.walls(&sc, &grid)?;
            if obstacles.len() > 64 {
                continue;
            }
            let mut exit = sc["tasks"]
                .as_array()
                .and_then(|tasks| tasks.iter().find(|t| t["id"] == "exit"))
                .context("invalid_garden")?
                .clone();
            exit["dependsOn"] = json!([]);
            exit["target"] = json!([GATE_X, EXIT_Y]);
            sc["resource"]["site"] = exit["target"].clone();
            sc["name"] = TEMPLATE["name"].clone();
            sc["obstacles"] = json!(obstacles);
            sc["tasks"] = json!([exit]);
            // Exactly two World ticks between successive half-grid samples.
            sc["agents"][0]["speed"] = json!(self.speed());
            let private = json!({"open":grid.as_slice(),"trail":[]});
            return Ok((sc, private));
        }
        bail!("maze_generation_failed")
    }

    fn moves(&self, grid: &[Value], p: Point) -> Vec<Value> {
        if p == self.point(self.north()) {
            return vec![json!({"bearingDeg":0,"distanceM":EXIT_DISTANCE})];
        }
        let mut options = Vec::new();
        for dir in 0..4 {
            if let Some(i) = self.junction(p) {
                if grid[i].as_u64().unwrap_or(0) & (1 << dir) == 0 {
                    continue;
                }
                options.push(json!({"bearingDeg":dir*90,"distanceM":2*self.half()}));
            } else if self.junction(offset(p, dir, 2)).is_none() {
                // A half-step stops in the corridor. Only forward/back are legal.
                continue;
            }
            options.push(json!({"bearingDeg":dir*90,"distanceM":self.half()}));
        }
        options
    }
}

fn near(value: &Value, expected: i32) -> bool {
    value
        .as_f64()
        .is_some_and(|v| (v - expected as f64).abs() < 1e-5)
}

// World records the starting pose and actual displacement. A request, a
// point within survey reach, or even a completed task alone is insufficient.
pub(super) fn crossed_gate(world: &Value) -> bool {
    let rover = &world["agents"][0];
    if rover["id"] != "rover-1" || !near(&rover["x"], GATE_X) || !near(&rover["y"], EXIT_Y) {
        return false;
    }
    let Some(last) = world["actions"].as_array().and_then(|actions| {
        actions
            .iter()
            .rev()
            .find(|a| a["type"] == "move" && a["agentId"] == "rover-1")
    }) else {
        return false;
    };
    let d = &last["direction"];
    let result = &last["result"];
    last["status"] == "completed"
        && near(&d["start"]["x"], GATE_X)
        && near(&d["start"]["y"], ORIGIN)
        && near(&d["bearingDeg"], 0)
        && near(&d["distanceM"], EXIT_DISTANCE)
        && near(&result["completedM"], EXIT_DISTANCE)
        && near(&result["position"]["x"], GATE_X)
        && near(&result["position"]["y"], EXIT_Y)
}

// Capture only actual World positions. Repeated snapshots during retries,
// observing, pauses and idle advances must not add to the travelled distance.
pub(super) fn record(run: &mut Value, world: &Value) -> Result<()> {
    let rover = &world["agents"][0];
    ensure!(rover["id"] == "rover-1", "invalid_maze_world");
    let x = rover["x"].as_f64().context("invalid_maze_world")?;
    let y = rover["y"].as_f64().context("invalid_maze_world")?;
    let level = run_level(run)?;
    let cell = |v: f64| (v - ORIGIN as f64) / level.speed();
    let p = [cell(x).round() as i32, cell(y).round() as i32];
    let aligned = (p[0] as f64 - cell(x)).abs() < 1e-5 && (p[1] as f64 - cell(y)).abs() < 1e-5;
    let state = &mut run["maze_state"];
    // The exit lane is independent of grid spacing. Its final tick can be
    // shorter than a normal tick, including a single 6 m move on easy.
    let in_lane = near(&rover["x"], GATE_X) && y < ORIGIN as f64 - 1e-5;
    if in_lane {
        state["exit_distance_m"] = json!(((ORIGIN as f64 - y) * 100.0).round() / 100.0);
    } else if aligned {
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
    let at_exit = crossed_gate(world);
    let available = if aligned && active.is_none() && !in_lane {
        level.moves(state["open"].as_array().context("invalid_maze_state")?, p)
    } else {
        vec![]
    };
    state["observation"] = json!({
        "tick":world["tick"], "agent_id":rover["id"],
        "battery":rover["battery"].as_f64().map(|v| (v*1000.0).round()/1000.0),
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
        "box_assign_task" | "box_submit_action" | "box_step" => {}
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
    let level = run_level(run)?;
    let grid: Grid = serde_json::from_value(state["open"].clone())?;
    ensure!(grid.len() == level.count(), "invalid_maze_state");
    let trail: Vec<Point> = serde_json::from_value(state["trail"].clone())?;
    let parent = level.towards_exit(&grid);
    let optimum =
        level.path_stats(&grid, &parent).0 as f64 * 4.0 * level.speed() + EXIT_DISTANCE as f64;
    let steps = trail.len().saturating_sub(1);
    let distance = steps as f64 * level.speed() + state["exit_distance_m"].as_f64().unwrap_or(0.0);
    let mut traversed = HashSet::new();
    let mut wrong_turns = 0;
    let mut dead_ends = HashSet::new();
    for edge in trail.windows(2) {
        let (a, b) = (edge[0], edge[1]);
        if !traversed.insert((a.min(b), a.max(b))) {
            continue;
        }
        if let Some(i) = level.junction(a) {
            let next = [a[0] + 4 * (b[0] - a[0]), a[1] + 4 * (b[1] - a[1])];
            if (grid[i].count_ones() >= 3 || i == level.south()) && level.point(parent[i]) != next {
                wrong_turns += 1;
            }
        }
        if let Some(i) = level.junction(b) {
            if i != level.north() && grid[i].count_ones() == 1 {
                dead_ends.insert(i);
            }
        }
    }
    let backtracks = trail.windows(3).filter(|p| p[0] == p[2]).count();
    let success = run["result"]["success"] == true;
    run["maze_score"] = json!({
        "wrong_turns":wrong_turns, "backtracks":backtracks,"dead_ends":dead_ends.len(),
        "distance_m":distance, "repeated_distance_m":(steps-traversed.len()) as f64*level.speed(),
        "shortest_distance_m":optimum,
        "efficiency":if success && distance>0.0 {optimum / distance} else {0.0},
        "elapsed_ticks":run["tick"], "elapsed_seconds":now().saturating_sub(run["created_at"].as_u64().unwrap_or(0))
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_and_difficulty_reproduce_the_layout() -> Result<()> {
        for (id, cells, pitch, length, choices) in [
            ("easy", 80, 30, 16, 8),
            ("normal", 168, 20, 40, 18),
            ("hard", 440, 12, 128, 20),
        ] {
            let level = difficulty(Some(id))?;
            let (sc, state) = level.generate(42)?;
            assert_eq!(state, level.generate(42)?.1);
            assert_ne!(state, level.generate(43)?.1);
            if id == "easy" {
                assert_eq!(state, difficulty(None)?.generate(42)?.1);
            }
            let grid: Grid = serde_json::from_value(state["open"].clone())?;
            assert_eq!(grid.len() - 1, cells);
            assert_eq!(sc["agents"][0]["speed"], pitch as f64 / 4.0);
            assert_eq!(
                level.path_stats(&grid, &level.towards_exit(&grid)),
                (length, choices)
            );
        }
        Ok(())
    }

    #[test]
    fn layouts_are_connected_trees_with_exactly_the_rendered_openings() -> Result<()> {
        for level in LEVELS.iter() {
            let crossing_ticks = (EXIT_DISTANCE as f64 / level.speed()).ceil() as u64;
            assert!(level.invitation_ticks >= (level.count() as u64 - 2) * 8 + crossing_ticks + 3);
            for seed in (0..256).chain([660, 1859, u32::MAX as u64]) {
                let (sc, state) = level
                    .generate(seed)
                    .with_context(|| format!("{} seed {seed}", level.id))?;
                let grid: Grid = serde_json::from_value(state["open"].clone())?;
                let walls = sc["obstacles"].as_array().unwrap();
                let parent = level.towards_exit(&grid);
                assert!(walls.len() <= 64 && grid[level.south()].count_ones() >= 2);
                assert_eq!(grid[level.fountain()], 0);
                assert_eq!(parent.iter().filter(|&&p| p == level.count()).count(), 1);
                assert_eq!(
                    grid.iter().map(|n| n.count_ones()).sum::<u32>(),
                    2 * (level.count() - 2) as u32
                );
                let (length, choices) = level.path_stats(&grid, &parent);
                let forks = grid.iter().filter(|m| m.count_ones() >= 3).count();
                let vertical = grid.iter().filter(|&&m| m & 4 != 0).count();
                let edges = grid.len() - 2;
                assert!(vertical.min(edges - vertical) >= edges / 4);
                match level.id.as_str() {
                    "easy" => assert!(length >= 16),
                    "normal" => assert!((40..=60).contains(&length) && forks >= 24 && choices >= 8),
                    "hard" => assert!(length >= 104 && forks >= 40 && choices >= 16),
                    _ => panic!("unexpected difficulty"),
                }
                for (i, mask) in grid.iter().enumerate() {
                    for dir in 0..4 {
                        let open = mask & (1 << dir) != 0;
                        if let Some(j) = level.neighbor(i, dir) {
                            assert_eq!(open, grid[j] & (1 << ((dir + 2) % 4)) != 0);
                            let [x, y] = offset(level.point(i), dir, 2)
                                .map(|v| (ORIGIN + v * level.half() / 2) as u64);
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
        }
        Ok(())
    }

    #[test]
    fn requires_a_completed_northbound_crossing_before_confirmation() -> Result<()> {
        for level in LEVELS.iter() {
            let (scene, state) = level.generate(42)?;
            let mut run = json!({"config":{"maze_mode":"explore","maze_difficulty":level.id},"maze_state":state});
            let mut world = json!({"agents":[{"x":128,"y":8,"id":"rover-1"}],
                "tasks":scene["tasks"],"actions":[],"tick":100});
            let assign = json!({"agent_id":"rover-1","task_id":"exit"});
            let work = json!({"agent_id":"rover-1","action":{"type":"work_task","taskId":"exit","targetTick":101,"expiresTick":120}});
            assert_eq!(scene["resource"]["site"], json!([128, 2]));
            assert_eq!(scene["tasks"][0]["target"], scene["resource"]["site"]);
            record(&mut run, &world)?;
            let obs = &run["maze_state"]["observation"];
            assert_eq!(obs["at_exit"], false);
            assert_eq!(obs["moves"], json!([{"bearingDeg":0,"distanceM":6}]));
            assert!(check_command(&run, "box_assign_task", &assign).is_err());
            world["tasks"][0]["status"] = json!("active");
            record(&mut run, &world)?;
            assert!(check_command(&run, "box_submit_action", &work).is_err());

            world["tasks"][0]["status"] = json!("pending");
            world["agents"][0]["y"] = json!(2);
            record(&mut run, &world)?;
            assert!(check_command(&run, "box_assign_task", &assign).is_err());
            world["actions"] = json!([{"type":"move","agentId":"rover-1","status":"completed",
                "direction":{"start":{"x":128,"y":8},"bearingDeg":0,"distanceM":6},
                "result":{"position":{"x":128,"y":2},"completedM":6}}]);
            for (field, value) in [
                ("/agents/0/y", json!(5)),
                ("/agents/0/x", json!(126)),
                ("/actions/0/status", json!("failed")),
                ("/actions/0/direction/start/y", json!(2)),
                ("/actions/0/direction/bearingDeg", json!(180)),
                ("/actions/0/result/completedM", json!(5)),
                ("/actions/0/result/position/y", json!(3)),
            ] {
                let mut invalid = world.clone();
                *invalid.pointer_mut(field).unwrap() = value;
                assert!(!crossed_gate(&invalid), "{field}");
            }
            record(&mut run, &world)?;
            assert_eq!(run["maze_state"]["observation"]["at_exit"], true);
            check_command(&run, "box_assign_task", &assign)?;
            world["tasks"][0]["status"] = json!("active");
            record(&mut run, &world)?;
            check_command(&run, "box_submit_action", &work)?;
            finish(&mut run)?;
            assert_eq!(run["maze_score"]["distance_m"], 6.0);
            assert_eq!(run["maze_score"]["repeated_distance_m"], 0.0);
        }
        Ok(())
    }

    #[test]
    fn scoring_is_independent_of_retries_and_counts_partial_moves() -> Result<()> {
        let (_, state) = difficulty(None)?.generate(42)?;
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
        for level in LEVELS.iter() {
            let (_, mut state) = level.generate(123)?;
            let grid: Grid = serde_json::from_value(state["open"].clone())?;
            let parent = level.towards_exit(&grid);
            let mut at = level.south();
            let mut trail = vec![level.point(at)];
            while at != level.north() {
                let dir = (0..4)
                    .find(|&d| level.neighbor(at, d) == Some(parent[at]))
                    .unwrap();
                for n in 1..=4 {
                    trail.push(offset(level.point(at), dir, n));
                }
                at = parent[at];
            }
            state["trail"] = json!(trail);
            state["exit_distance_m"] = json!(EXIT_DISTANCE);
            let mut run = json!({"config":{"maze_mode":"explore","maze_difficulty":level.id},"maze_state":state,"result":{"success":true},"created_at":now()});
            finish(&mut run)?;
            let score = &run["maze_score"];
            assert_eq!(score["efficiency"], 1.0);
            assert_eq!(score["wrong_turns"], 0);
            assert_eq!(score["backtracks"], 0);
            assert_eq!(score["repeated_distance_m"], 0.0);
            assert_eq!(
                score["distance_m"],
                (level.path_stats(&grid, &parent).0 as i32 * level.half() * 2 + EXIT_DISTANCE)
                    as f64
            );
        }
        Ok(())
    }
}
