//! Force the OS to reject writes to exactly one live journal. These tests do
//! not require filling a disk or exposing test switches in a deployed service.
use super::*;
use crate::world::{runtime, Session};
use axum::http::{HeaderMap, Method, Uri};
use box_physics::Simulation;

fn create(dir: &Path) -> (Session, HeaderMap) {
    let input = json!({"seed":42, "dispatchMode":"external", "physicsMode":"rapier"});
    let scene = crate::scenes::scene(&input).unwrap();
    let sim = Simulation::create(&scene, &input).unwrap();
    let (session, wire) = Session::new(
        sim,
        scene,
        None,
        &runtime(true, true),
        None,
        Some(dir),
        1 << 20,
    )
    .unwrap();
    let body: Value = serde_json::from_slice(&wire).unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        format!("Bearer {}", s(&body["adminToken"]))
            .parse()
            .unwrap(),
    );
    (session, headers)
}
fn fail_next_write(session: &mut Session) -> PathBuf {
    let journal = session.journal.as_mut().unwrap();
    let path = segment(&journal.dir, &journal.id, journal.index);
    journal.file = Some(File::open(&path).unwrap());
    path
}

#[test]
fn append_failure_freezes_only_its_session_and_keeps_the_last_durable_frame() {
    let dir = tempfile::tempdir().unwrap();
    let (mut broken, auth) = create(dir.path());
    let (mut healthy, _) = create(dir.path());
    let path = fail_next_write(&mut broken);
    let before = fs::read(&path).unwrap();
    let step: Uri = format!("/sessions/{}/step", broken.id).parse().unwrap();
    let state: Uri = format!("/sessions/{}", broken.id).parse().unwrap();
    let command = json!({"count":1});
    let error = broken
        .request(Method::POST, &step, &auth, &command)
        .unwrap_err();
    assert_eq!(error.0, 503);
    assert_eq!(error.code(), "journal_write_failed");
    assert_eq!(error.1["journalFailure"]["code"], "journal_io_error");
    assert_eq!(broken.journal.as_ref().unwrap().info()["healthy"], false);
    assert_eq!(broken.meta()["sessionError"], "journal_write_failed");
    assert!(!broken.running);
    let tick = broken.sim.tick();
    assert_eq!(
        broken
            .request(Method::POST, &step, &auth, &command)
            .unwrap_err()
            .0,
        503
    );
    assert_eq!(broken.sim.tick(), tick);
    assert!(broken
        .request(Method::GET, &state, &auth, &Value::Null)
        .is_ok());
    assert!(healthy.step().unwrap());
    assert_eq!(healthy.revision, 1);
    assert_eq!(healthy.journal.as_ref().unwrap().info()["healthy"], true);
    broken.close("deleted");
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn geometry_is_never_installed_after_a_failed_journal_commit() {
    let dir = tempfile::tempdir().unwrap();
    let (mut session, auth) = create(dir.path());
    let before = session.world.clone();
    let input = json!({
        "expectedRevision":0, "expectedGeometryRevision":0, "requestId":"change",
        "operations":[{"op":"add", "id":"block", "obstacle":{
            "id":"block","x":95,"y":95,"w":2,"h":2,"height":1
        }}]
    });
    let uri: Uri = format!("/sessions/{}/scene-geometry", session.id)
        .parse()
        .unwrap();
    fail_next_write(&mut session);
    let error = session
        .request(Method::POST, &uri, &auth, &input)
        .unwrap_err();
    assert_eq!(error.code(), "journal_write_failed");
    assert_eq!(error.1["rollbackRestored"], true);
    assert_eq!(session.revision, 0);
    assert_eq!(session.frames.len(), 1);
    assert_eq!(session.world, before);
    assert_eq!(session.sim.snapshot().unwrap(), before);
}
