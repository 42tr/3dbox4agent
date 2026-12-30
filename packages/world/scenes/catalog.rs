//! Embedded World presets shared by World and task Control. Keep the original
//! bytes so an outstanding invitation can detect a changed scene on upgrade.
use serde_json::{value::RawValue, Value};
use std::sync::LazyLock;

pub struct Builtin {
    pub source: &'static str,
    pub scene: Value,
}

pub static BUILTINS: LazyLock<Vec<Builtin>> = LazyLock::new(|| {
    // Keep the two original task scenes first for older discovery clients.
    let presets: Vec<&RawValue> =
        serde_json::from_str(include_str!("builtins.json")).expect("embedded scene presets");
    [
        include_str!("industrial-park-v2.json"),
        include_str!("industrial-park-contention-v1.json"),
        include_str!("garden-maze.json"),
        include_str!("shore-rescue.json"),
        include_str!("shore-echelons.json"),
        include_str!("shore-sea-state.json"),
        include_str!("shore-surface.json"),
    ]
    .into_iter()
    .chain(presets.into_iter().map(RawValue::get))
    .map(|source| Builtin {
        source,
        scene: serde_json::from_str(source).expect("embedded scene"),
    })
    .collect()
});

pub fn find(id: &str) -> Option<&'static Builtin> {
    BUILTINS.iter().find(|item| item.scene["id"] == id)
}
