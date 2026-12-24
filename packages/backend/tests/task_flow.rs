//! Exercise the same checkpoint path used by the journal and fork commands.
use box_physics::Simulation;
use serde_json::{json, Value};

fn scene() -> Value {
    let task = |id: &str, x: f64| {
        json!({
            "id":id,"name":id,"behavior":"survey","role":"rover","capability":"survey",
            "target":[x,30],"duration":3,"dependsOn":[]
        })
    };
    json!({
        "id":"test-flow","name":"patrol","worldSize":100,"sensorRange":30,
        "communication":{"range":100,"delay":1,"lossRate":0,"ttl":30,"maxPerTick":8,"maxBytes":256},
        "resource":{"warehouse":[15,50],"site":[75,75]},"obstacles":[],
        "agents":[{"spawns":[{"id":"rover","x":20,"y":30,"heading":0}],"role":"rover","label":"rover",
                   "count":1,"capabilities":["survey"],"speed":1.2,"mobility":"ground"}],
        "tasks":[task("pool",24.0),task("garden",32.0),task("exit",20.0)],
        "taskFlow":{"version":1,"nodes":[
            {"id":"launch","name":"launch","type":"wait","match":"all","timeout":5,
             "conditions":[{"kind":"tick","op":"gte","value":4}]},
            {"id":"check","name":"check","type":"branch","match":"all",
             "conditions":[{"kind":"near","agentId":"rover","x":24,"z":30,"radius":1.0}]},
            {"id":"delay","name":"delay","type":"delay","steps":2}
        ],"links":[
            {"from":"launch","port":"yes","to":"pool"},
            {"from":"pool","port":"out","to":"check"},
            {"from":"check","port":"yes","to":"delay"},
            {"from":"delay","port":"out","to":"garden"},
            {"from":"check","port":"no","to":"exit"}
        ]}
    })
}

#[test]
fn restoring_each_tick_preserves_gates_and_decisions() {
    for mode in ["kinematic", "rapier"] {
        let mut continuous =
            Simulation::create(&scene(), &json!({"seed":42,"physicsMode":mode})).unwrap();
        let mut resumed = Simulation::restore(&continuous.snapshot().unwrap()).unwrap();
        while !continuous.done() && continuous.tick() < 100 {
            continuous.step().unwrap();
            resumed.step().unwrap();
            let now = continuous.snapshot().unwrap();
            let after = resumed.snapshot().unwrap();
            for field in [
                "tick",
                "tasks",
                "taskFlow",
                "taskFlowState",
                "done",
                "failed",
            ] {
                assert_eq!(
                    after[field],
                    now[field],
                    "{} tick {} {field}",
                    mode,
                    continuous.tick()
                );
            }
            resumed = Simulation::restore(&after).unwrap();
        }
        let end = resumed.snapshot().unwrap();
        assert_eq!(end["done"], true);
        assert_eq!(end["failed"], false);
        let progress = &end["taskFlowState"];
        assert_eq!(progress["nodes"]["launch"]["at"], 4);
        assert_eq!(progress["nodes"]["check"]["outcome"], "yes");
        assert_eq!(progress["skipped"], json!(["exit"]));
        assert!(end["tasks"][2]["assignee"].is_null());
        assert_eq!(end["tasks"][1]["status"], "done");
        let mut invalid = end;
        invalid["taskFlowState"]["skipped"] = json!(["garden"]);
        assert!(Simulation::restore(&invalid).is_err());
    }
}
