//! Rank only validated, finalized results for the same course, engine,
//! control mode and scoring rule. Do all comparisons in centiseconds.
use crate::common::*;
use serde_json::{json, Value};
use std::collections::HashMap;

fn identity(row: &Value) -> Option<String> {
    if !hex_id(s(&row["courseHash"]))
        || !hex_id(s(&row["engineHash"]))
        || !matches!(s(&row["mode"]), "manual" | "mixed" | "baseline")
    {
        return None;
    }
    let rule = if let Some(score) = row.get("score").filter(|s| !s.is_null()) {
        if score["format"] != "3dbox-drone-score-v1"
            || score["ruleId"] != "elapsed-collision-v1"
            || score["collisionPenaltySeconds"].as_u64()? > 60
        {
            return None;
        }
        json!(["elapsed-collision-v1", score["collisionPenaltySeconds"]])
    } else {
        json!(["elapsed-v1"])
    };
    Some(hash(encode(&(
        &row["courseHash"],
        &row["engineHash"],
        &row["mode"],
        rule,
    ))))
}
fn metric(row: &Value) -> Option<i64> {
    let elapsed = row["elapsed"].as_f64()?;
    let collisions = row["collisions"].as_u64()?;
    if row["finalized"] != true
        || row["outcome"] != "completed"
        || !(0.0..=240.).contains(&elapsed)
        || collisions > 10000
        || row["passed"] != row["total"]
        || u(&row["total"]) < 1
    {
        return None;
    }
    let cents = |n: f64| (n * 100.).round() as i64;
    if let Some(score) = row.get("score").filter(|s| !s.is_null()) {
        let penalty = score["penaltySeconds"].as_u64()?;
        let adjusted = cents(score["adjustedSeconds"].as_f64()?);
        if score["completed"] != true
            || score["collisions"] != collisions
            || cents(score["rawSeconds"].as_f64()?) != cents(elapsed)
            || penalty != collisions * score["collisionPenaltySeconds"].as_u64()?
            || adjusted != cents(elapsed + penalty as f64)
        {
            return None;
        }
        return Some(adjusted);
    }
    Some(cents(elapsed))
}
fn seconds(cents: i64) -> f64 {
    cents as f64 / 100.
}
pub fn rank(
    rows: &[Value],
    q: &HashMap<String, String>,
    config: impl FnOnce(&str) -> Api<Value>,
) -> Api<Value> {
    let invalid = || bad("invalid_leaderboard_query");
    let number = |key: &str, default: usize| {
        if let Some(s) = q.get(key) {
            if !s.bytes().all(|v| v.is_ascii_digit()) {
                return Err(invalid());
            }
            s.parse::<usize>().map_err(|_| invalid())
        } else {
            Ok(default)
        }
    };
    let limit = number("limit", 20)?;
    let offset = number("offset", 0)?;
    if q.keys()
        .any(|k| !matches!(k.as_str(), "limit" | "offset" | "attemptId" | "groupId"))
        || q.get("groupId").is_some_and(|s| !hex_id(s))
        || q.get("attemptId").is_some_and(|s| !uuid(s))
        || !(1..=50).contains(&limit)
        || offset > 500
    {
        return Err(invalid());
    }
    let target = if let Some(id) = q.get("attemptId") {
        Some(
            rows.iter()
                .find(|r| r["id"] == *id)
                .ok_or_else(|| err(404, "attempt_not_found"))?,
        )
    } else {
        None
    };
    let mut buckets: HashMap<String, Vec<(i64, &Value)>> = HashMap::new();
    for row in rows {
        if let Some(id) = identity(row) {
            if let Some(value) = metric(row) {
                buckets.entry(id).or_default().push((value, row))
            }
        }
    }
    let mut groups = Vec::with_capacity(buckets.len());
    for (id, entries) in &mut buckets {
        entries.sort_by(|(_, a), (_, b)| {
            s(&a["createdAt"])
                .cmp(s(&b["createdAt"]))
                .then_with(|| s(&a["id"]).cmp(s(&b["id"])))
        });
        let recent = entries.last().unwrap().1;
        let best = entries.iter().map(|e| e.0).min().unwrap();
        let mut group = select(
            recent,
            &[
                "courseName",
                "courseHash",
                "engineHash",
                "mode",
                "courseSource",
            ],
        );
        extend(
            &mut group,
            json!({"id":id,"courseReference":recent["courseReference"],"metric":if recent["score"].is_object(){"elapsed-collision-v1"}else{"elapsed-v1"},
            "collisionPenaltySeconds":recent["score"]["collisionPenaltySeconds"],"total":entries.len(),"bestSeconds":seconds(best),"latestAt":recent["createdAt"]}),
        );
        groups.push(group)
    }
    groups.sort_by(|a, b| {
        s(&b["latestAt"])
            .cmp(s(&a["latestAt"]))
            .then_with(|| s(&a["id"]).cmp(s(&b["id"])))
    });
    let selected = if let Some(id) = q.get("groupId") {
        Some(
            groups
                .iter()
                .find(|g| g["id"] == *id)
                .ok_or_else(|| err(404, "leaderboard_group_not_found"))?,
        )
    } else {
        target
            .and_then(identity)
            .and_then(|id| groups.iter().find(|g| g["id"] == id))
            .or_else(|| groups.iter().find(|g| g["mode"] == "manual"))
            .or_else(|| groups.first())
    };
    let mut out = json!({"format":"3dbox-drone-leaderboard-v1","groups":groups,"selection":null,"group":null});
    let Some(selected) = selected else {
        return Ok(out);
    };
    out["selection"] = selected["id"].clone();
    let entries = &buckets[s(&selected["id"])];
    let mut previous: Option<(i64, &Value)> = None;
    let mut best: Option<i64> = None;
    let mut scores = vec![];
    for &(v, e) in entries {
        let item = json!({"id":e["id"],"createdAt":e["createdAt"],"seconds":seconds(v),"rawSeconds":e["elapsed"],"collisions":e["collisions"],
            "penaltySeconds":u(&e["score"]["penaltySeconds"]),"previousAttemptId":previous.map(|(_,r)|&r["id"]),
            "deltaPreviousSeconds":previous.map(|(p,_)|seconds(v-p)),"deltaPreviousBestSeconds":best.map(|p|seconds(v-p)),"newBest":best.is_none_or(|p|v<p)});
        previous = Some((v, e));
        best = Some(best.unwrap_or(v).min(v));
        scores.push((v, item))
    }
    scores.sort_by_key(|p| p.0);
    let best = best.unwrap();
    let (mut last, mut rank) = (None, 0);
    let mut entries = Vec::new();
    for (i, (v, mut item)) in scores.into_iter().enumerate() {
        if last != Some(v) {
            rank = i + 1
        }
        last = Some(v);
        extend(
            &mut item,
            json!({"rank":rank,"deltaBestSeconds":seconds(v-best),"isBest":v==best}),
        );
        entries.push(item)
    }
    let offset = offset.min((entries.len() - 1) / limit * limit);
    let mut group = selected.clone();
    let configuration = config(s(&entries[0]["id"]))?;
    extend(
        &mut group,
        json!({"configuration":configuration,"offset":offset,"limit":limit,"hasMore":offset+limit<entries.len(),
        "entries":&entries[offset..(offset+limit).min(entries.len())],"comparison":target.and_then(|row|entries.iter().find(|e|e["id"]==row["id"]))}),
    );
    out["group"] = group;
    Ok(out)
}
