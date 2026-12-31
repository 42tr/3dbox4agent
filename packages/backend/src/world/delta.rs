//! Version 1 deltas shared by WebSocket streams and journal snapshots.
use serde_json::{json, Map, Value};

fn replacement(value: &Value) -> Value {
    json!([0, value])
}
fn unsafe_key(key: &str) -> bool {
    matches!(key, "__proto__" | "prototype" | "constructor")
}

pub fn diff(before: &Value, after: &Value) -> Value {
    diff_at(before, after, None)
}

// The verified event prefix has moved from before to after. Only the root
// events array is append-only. Other fields follow normal delta semantics.
pub(super) fn advanced(before: &Value, after: &Value, prefix: usize) -> Value {
    diff_at(before, after, Some(prefix))
}
fn append_events(value: &Value, prefix: usize) -> Value {
    let events = value.as_array().expect("world event array");
    if events.len() == prefix {
        return Value::Null;
    }
    if events.len() > 20_000 {
        return replacement(value);
    }
    let appended = events
        .iter()
        .enumerate()
        .skip(prefix)
        .map(|(i, event)| (i.to_string(), replacement(event)))
        .collect();
    Value::Array(vec![2.into(), events.len().into(), Value::Object(appended)])
}
fn diff_at(before: &Value, after: &Value, prefix: Option<usize>) -> Value {
    match (before, after) {
        (Value::Object(a), Value::Object(b)) => {
            let mut changes = Map::new();
            for k in a.keys().filter(|k| !b.contains_key(*k)) {
                changes.insert(k.clone(), json!([3]));
            }
            for (k, v) in b {
                let patch = match (k.as_str(), prefix, a.get(k)) {
                    ("events", Some(n), _) => append_events(v, n),
                    (_, _, Some(old)) => diff(old, v),
                    _ => replacement(v),
                };
                if !patch.is_null() {
                    if unsafe_key(k) {
                        return replacement(after);
                    }
                    changes.insert(k.clone(), patch);
                }
            }
            if changes.is_empty() {
                Value::Null
            } else {
                Value::Array(vec![1.into(), Value::Object(changes)])
            }
        }
        (Value::Array(a), Value::Array(b)) if b.len() <= 20_000 => {
            let mut changes = Map::new();
            for (i, v) in b.iter().enumerate() {
                let patch = match a.get(i) {
                    // Settled action rows can dominate the array. Avoid
                    // allocating nested patch maps for an unchanged row.
                    Some(old) if old == v => continue,
                    Some(old) => diff(old, v),
                    None => replacement(v),
                };
                if !patch.is_null() {
                    changes.insert(i.to_string(), patch);
                }
            }
            if changes.is_empty() && a.len() == b.len() {
                Value::Null
            } else {
                Value::Array(vec![2.into(), b.len().into(), Value::Object(changes)])
            }
        }
        _ if before == after => Value::Null,
        _ => replacement(after),
    }
}

pub fn apply(base: &mut Value, patch: &Value) -> Option<()> {
    apply_at(base, patch, 0)
}
fn apply_at(base: &mut Value, patch: &Value, depth: u32) -> Option<()> {
    if patch.is_null() {
        return Some(());
    }
    if depth > 64 {
        return None;
    }
    match patch.as_array()?.as_slice() {
        [t, value] if t == 0 => *base = value.clone(),
        [t, Value::Object(changes)] if t == 1 => {
            let map = base.as_object_mut()?;
            for (k, change) in changes {
                if unsafe_key(k) {
                    return None;
                }
                if let [del] = change.as_array()?.as_slice() {
                    if del != 3 {
                        return None;
                    }
                    map.shift_remove(k)?;
                } else {
                    if !map.contains_key(k) && change[0] != 0 {
                        return None;
                    }
                    apply_at(map.entry(k).or_insert(Value::Null), change, depth + 1)?;
                }
            }
        }
        [t, len, Value::Object(changes)] if t == 2 => {
            let list = base.as_array_mut()?;
            let n = usize::try_from(len.as_u64()?)
                .ok()
                .filter(|&n| n <= 20_000)?;
            list.truncate(n);
            for (i, entry) in list.iter_mut().enumerate() {
                if let Some(change) = changes.get(&i.to_string()) {
                    apply_at(entry, change, depth + 1)?
                }
            }
            for i in list.len()..n {
                let change = changes.get(&i.to_string())?;
                if change[0] != 0 {
                    return None;
                }
                let mut next = Value::Null;
                apply_at(&mut next, change, depth + 1)?;
                list.push(next);
            }
            for k in changes.keys() {
                let i = k.parse::<usize>().ok()?;
                if i >= n || i.to_string() != *k {
                    return None;
                }
            }
        }
        _ => return None,
    }
    Some(())
}
#[test]
fn roundtrip_and_malformed() {
    let mut a = json!({"a":[1,{"n":2}],"b":true});
    let b = json!({"a":[3,{"n":2,"d":false},4],"c":null});
    let patch = diff(&a, &b);
    apply(&mut a, &patch).unwrap();
    assert_eq!(a, b);
    assert!(apply(&mut a, &json!([1,{"__proto__":[0,"x"]}])).is_none());
    assert!(apply(&mut a["a"], &json!([2, 50000, {}])).is_none());
}

#[test]
fn moved_events_match_regular_delta_and_restore() {
    let original = json!({"events":[{"seq":1,"type":"info"}],"tick":8,"inner":{"events":[3]}});
    for next in [
        original.clone(),
        json!({"events":[{"seq":1,"type":"info"},{"seq":2},{"seq":3}],"tick":9,"inner":{"events":[4]}}),
    ] {
        let mut base = original.clone();
        base["events"] = json!([]);
        let patch = advanced(&base, &next, 1);
        assert_eq!(patch, diff(&original, &next));
        let mut applied = original.clone();
        apply(&mut applied, &patch).unwrap();
        assert_eq!(applied, next);
    }
}
