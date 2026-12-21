//! Minimum-cost maximum matching over the coordinator's scoped candidates.
//! Tie-breaking follows the external planner, including deterministic sharding.
use crate::common::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, BinaryHeap, HashMap},
};

struct Arc {
    to: usize,
    reverse: usize,
    open: bool,
    cost: i64,
}
fn edge(graph: &mut [Vec<Arc>], from: usize, to: usize, cost: i64) -> usize {
    let index = graph[from].len();
    let reverse = graph[to].len();
    graph[from].push(Arc {
        to,
        reverse,
        open: true,
        cost,
    });
    graph[to].push(Arc {
        to: from,
        reverse: index,
        open: false,
        cost: -cost,
    });
    index
}
fn augment(graph: &mut [Vec<Arc>], sink: usize, potential: &mut [i64]) -> bool {
    let mut distances = vec![i64::MAX; graph.len()];
    let mut prior = vec![None; graph.len()];
    let mut queue = BinaryHeap::from([Reverse((0, 0))]);
    distances[0] = 0;
    while let Some(Reverse((d, node))) = queue.pop() {
        if distances[node] != d {
            continue;
        }
        for (index, a) in graph[node].iter().enumerate().filter(|(_, a)| a.open) {
            let candidate = d + a.cost + potential[node] - potential[a.to];
            if candidate < distances[a.to] {
                prior[a.to] = Some((node, index));
                distances[a.to] = candidate;
                queue.push(Reverse((candidate, a.to)));
            }
        }
    }
    if prior[sink].is_none() {
        return false;
    }
    for (p, d) in potential.iter_mut().zip(distances) {
        if d != i64::MAX {
            *p += d
        }
    }
    let mut node = sink;
    while let Some((from, index)) = prior[node] {
        let reverse = graph[from][index].reverse;
        graph[from][index].open = false;
        graph[node][reverse].open = true;
        node = from;
    }
    true
}
pub fn shard(task: &str, count: usize) -> usize {
    let digest = Sha256::digest(task);
    u32::from_be_bytes(digest[..4].try_into().unwrap()) as usize % count
}
pub fn plan(view: &Value, part: usize, count: usize) -> Api<Vec<(String, String)>> {
    let invalid = || bad("runner_planner_input");
    let size = view["worldSize"].as_f64().unwrap_or(100.);
    if !(100.0..=256.0).contains(&size) || count == 0 {
        return Err(invalid());
    }
    let mut tasks: Vec<_> = array(&view["tasks"])
        .iter()
        .filter(|t| shard(s(&t["id"]), count) == part)
        .collect();
    tasks.sort_unstable_by_key(|t| s(&t["id"]));
    let agents: BTreeSet<_> = tasks
        .iter()
        .flat_map(|t| array(&t["candidates"]).iter().map(|a| s(&a["id"])))
        .collect();
    if tasks.len() > 100 || agents.len() > 300 || tasks.windows(2).any(|t| t[0]["id"] == t[1]["id"])
    {
        return Err(invalid());
    }
    if agents.is_empty() {
        return Ok(Vec::new());
    }
    let base = 1 + tasks.len();
    let sink = base + agents.len();
    let indices: HashMap<_, _> = agents
        .into_iter()
        .enumerate()
        .map(|(i, id)| (id, i + base))
        .collect();
    let mut graph: Vec<Vec<Arc>> = (0..=sink).map(|_| vec![]).collect();
    let mut assignment = Vec::new();
    let priority_cost = (2_000_001i64)
        .max(1 + tasks.len() as i64 * (100. * size.hypot(size) + 5000.).ceil() as i64);
    for (i, t) in tasks.iter().enumerate() {
        let id = s(&t["id"]);
        let priority = t["priority"].as_u64().unwrap_or(0);
        if priority > 100 || !token_id(id, 64) {
            return Err(invalid());
        }
        edge(
            &mut graph,
            0,
            i + 1,
            (100 - priority as i64) * priority_cost,
        );
        let mut candidates: Vec<_> = array(&t["candidates"]).iter().collect();
        let previous = array(&view["decisions"])
            .iter()
            .rev()
            .find(|d| d["taskId"] == id);
        if let Some(d) = previous.filter(|d| {
            d["status"] == "failed"
                && matches!(s(&d["reason"]), "interrupted" | "dropped" | "unavailable")
                || d["status"] == "rejected" && d["reason"] == "not_available"
        }) {
            if candidates.len() > 1 {
                candidates.retain(|a| a["id"] != d["agentId"])
            }
        }
        candidates.sort_unstable_by_key(|a| s(&a["id"]));
        let mut last = "";
        for a in candidates {
            let name = s(&a["id"]);
            let [x, y, tx, ty, battery] = [
                n(&a["x"]),
                n(&a["y"]),
                n(&t["target"][0]),
                n(&t["target"][1]),
                n(&a["battery"]),
            ];
            if last == name
                || !token_id(name, 64)
                || ![x, y, tx, ty].iter().all(|v| (0.0..=size).contains(v))
                || !(0.0..=100.0).contains(&battery)
            {
                return Err(invalid());
            }
            last = name;
            let cost =
                (100. * (x - tx).hypot(y - ty) + 50. * (100. - battery)).round_ties_even() as i64;
            let index = edge(&mut graph, 1 + i, indices[name], cost);
            assignment.push((1 + i, index, id, name));
        }
    }
    for i in base..sink {
        edge(&mut graph, i, sink, 0);
    }
    let mut potential = vec![0; sink + 1];
    while augment(&mut graph, sink, &mut potential) {}
    Ok(assignment
        .into_iter()
        .filter(|(node, arc, _, _)| !graph[*node][*arc].open)
        .map(|(_, _, t, a)| (t.to_owned(), a.to_owned()))
        .collect())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cardinality_before_distance_and_priority_before_cost() {
        let a = json!({"id":"a","x":2,"y":2,"battery":100});
        let b = json!({"id":"b","x":30,"y":30,"battery":40});
        let view = json!({"tasks":[{"id":"one","target":[2,2],"candidates":[a,b]},
        {"id":"two","target":[80,80],"priority":2,"candidates":[a]},
        {"id":"three","target":[2,2],"priority":1,"candidates":[a]}]});
        assert_eq!(
            plan(&view, 0, 1).unwrap(),
            [("one".into(), "b".into()), ("two".into(), "a".into())]
        );
    }
}
