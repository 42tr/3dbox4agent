use super::flight::Status;
use super::*;
use axum::{
    body::Body,
    http::{HeaderMap, Method, Uri},
};
use tokio::time::timeout;

async fn payload(body: Body, max: usize, allowed: &[&str]) -> Api<Value> {
    let bytes = read(body, max).await.map_err(|e| {
        if e.0 == 413 {
            err(413, "body_too_large")
        } else {
            e
        }
    })?;
    let value = parse(&bytes)?;
    fields(&value, allowed)?;
    Ok(value)
}
fn unavailable() -> ApiError {
    err(429, "training_session_limit")
}
fn attempt_gone() -> ApiError {
    err(404, "attempt_not_found")
}
fn credentials(session: &Session, status: u16) -> Api {
    Ok(response(status, &session.credentials()))
}
impl World {
    async fn create_training(&self, headers: &HeaderMap, input: Value) -> Api {
        if ["presetId", "courseRef", "draft"]
            .iter()
            .filter(|&&k| input.get(k).is_some())
            .count()
            != 1
        {
            return Err(bad("select_one_course"));
        }
        let key = s(&input["creationKey"]);
        if key.len() < 32 || !token_id(key, 64) {
            return Err(bad("invalid_creation_key"));
        }
        if input
            .get("clock")
            .is_some_and(|v| v != "manual" && v != "realtime")
        {
            return Err(bad("invalid_clock"));
        }
        if input.get("record").is_some_and(|v| !v.is_boolean()) {
            return Err(bad("invalid_recording"));
        }
        if input
            .get("pageScoped")
            .is_some_and(|v| !v.is_boolean() || v == true && input["record"] == true)
        {
            return Err(bad("invalid_fields"));
        }
        if input["record"] == true || input.get("courseRef").is_some() {
            self.0.runs.authorize(headers)?
        }
        let key = hash(key);
        let lock = self.training().creation[usize::from_str_radix(&key[..2], 16).unwrap() % 64]
            .clone()
            .lock_owned()
            .await;
        let signature = hash(canonical(&input));
        let previous = {
            let mut registry = self.training().registry();
            registry.prune();
            if registry.creations.len() >= 512 && !registry.creations.contains_key(&key) {
                return Err(err(429, "creation_rate_limit"));
            }
            registry.creations.get(&key).cloned()
        };
        if let Some(r) = previous {
            if r.signature != signature {
                return Err(conflict("creation_key_conflict"));
            }
            return self
                .training_access(&r.id, |session, _| credentials(session, 200))
                .await
                .map_err(|e| {
                    if e.0 == 404 {
                        err(410, "session_expired")
                    } else {
                        e
                    }
                });
        }
        let slot = self.reserve().map_err(|_| unavailable())?;
        let job = self.clone();
        self.0
            .workers
            .run(move || {
                // Retain the keyed lock until the session and receipt are both
                // installed, even if the requesting socket disappears.
                let _lock = lock;
                let service = job.training();
                let mut session = service.create(&input)?;
                let reply = credentials(&session, 201)?;
                session.update(&job.0.runs)?;
                let mut registry = service.registry();
                registry.creations.insert(
                    key,
                    Receipt {
                        signature,
                        id: session.id.clone(),
                        expires: Instant::now() + service.ttl,
                    },
                );
                registry.install(session, slot);
                Ok(reply)
            })
            .await
    }
    async fn session_http(
        &self,
        id: &str,
        rest: &[&str],
        method: Method,
        headers: &HeaderMap,
        uri: &Uri,
        body: Body,
    ) -> Api {
        let entry = self.training().lookup(id)?;
        let credential = bearer(headers)
            .filter(|v| v.len() == 43 && token_id(v, 43))
            .ok_or_else(auth_error)?
            .to_string();
        let verify = move |session: &mut Session| -> Api<()> {
            session.authorize(&credential)?;
            session.touched = Instant::now();
            Ok(())
        };
        match (method.as_str(), rest) {
            ("GET", []) => {
                let q = query(uri);
                let after = q
                    .get("afterTick")
                    .map(|v| {
                        if v.len() > 10 || !v.bytes().all(|n| n.is_ascii_digit()) {
                            return Err(bad("invalid_tick"));
                        }
                        v.parse::<u64>().map_err(|_| bad("invalid_tick"))
                    })
                    .transpose()?;
                let mut changed = entry.wake.subscribe();
                let auth = verify.clone();
                let permit = crate::world::enter_session(&entry.queue)?;
                let (ready, permit) = self
                    .training_in_slot(entry.clone(), permit, move |session, _| {
                        auth(session)?;
                        let polling = after.is_some()
                            && session.clock == "realtime"
                            && session.run.state.status == Status::Running;
                        if polling && after == Some(session.run.state.tick) {
                            return Ok(None);
                        }
                        let mut value = session.describe();
                        if polling {
                            value["tickPolling"] = true.into()
                        }
                        Ok(Some(ok(&value)))
                    })
                    .await?;
                if let Some(response) = ready {
                    return Ok(response);
                }
                // Keep only the queue position across both reads. The session
                // mutex and worker remain available for the tick we await.
                let _ = timeout(Duration::from_secs(2), changed.changed()).await;
                self.training_in_slot(entry, permit, move |session, _| {
                    verify(session)?;
                    let mut v = session.describe();
                    v["tickPolling"] = true.into();
                    Ok(ok(&v))
                })
                .await
                .map(|(reply, _)| reply)
            }
            ("DELETE", []) => {
                self.training_access(id, move |session, service| {
                    verify(session)?;
                    session.pause();
                    session.persist(service, true, false, "suspended")?;
                    session.retired = Some("suspended");
                    Ok(ok(&json!({"deleted":true})))
                })
                .await
            }
            ("GET", ["observations"]) => {
                self.training_access(id, move |session, _| {
                    verify(session)?;
                    Ok(ok(&session.run.observe()))
                })
                .await
            }
            ("GET", ["report"]) => {
                self.training_access(id, move |session, _| {
                    verify(session)?;
                    Ok(ok(&session.report()))
                })
                .await
            }
            ("POST", ["suspend"]) => {
                let v = payload(body, 8192, &["episode"]).await?;
                self.training_access(id, move |session, service| {
                    verify(session)?;
                    if v["episode"] != session.run.state.episode {
                        return Err(conflict("stale_episode"));
                    }
                    session.pause();
                    let _ = session.persist(service, true, false, "page_hidden");
                    Ok(ok(&session.describe()))
                })
                .await
            }
            ("POST", [action @ ("commands" | "steps")]) => {
                let steps = *action == "steps";
                let v = parse(&read(body, 8192).await?)?;
                self.training_access(id, move |session, service| {
                    verify(session)?;
                    Ok(ok(&session.command(service, &v, steps)?))
                })
                .await
            }
            _ => Err(missing()),
        }
    }
    pub(in crate::world) async fn manage_training(
        &self,
        id: &str,
        command: &str,
        key: &str,
    ) -> Api {
        let lock = self.training().commands.clone().lock_owned().await;
        let signature = format!("{id}/{command}");
        {
            let reg = self.training().registry();
            if let Some((prior, reply)) = reg.operations.get(key) {
                if *prior != signature {
                    return Err(conflict("request_id_conflict"));
                }
                return Ok(ok(reply));
            }
            if reg.operations.len() >= 4096 {
                return Err(err(429, "command_limit"));
            }
        }
        let command = command.to_string();
        let key = key.to_string();
        self.training_access(id, move |session, service| {
            let _lock = lock;
            let result = session.manage(service, &command)?;
            service
                .registry()
                .operations
                .insert(key, (signature, result.clone()));
            Ok(ok(&result))
        })
        .await
        .map_err(|e| {
            if e.0 == 404 {
                conflict("managed_run_not_active")
            } else {
                e
            }
        })
    }
    async fn recover_training(&self, attempt: String, input: Value) -> Api {
        let key = s(&input["requestId"]).to_string();
        if !request_key(&key) {
            return Err(bad("invalid_request_id"));
        }
        let lock = self.training().maintenance.clone().lock_owned().await;
        let (prior, live) = {
            let mut reg = self.training().registry();
            reg.prune();
            (reg.recoveries.get(&key).cloned(), reg.summary(&attempt))
        };
        if let Some(old) = prior {
            let Some((id, token_hash)) = old.signature.split_once('/') else {
                return Err(conflict("recovery_superseded"));
            };
            if id != attempt {
                return Err(conflict("request_id_conflict"));
            }
            let token_hash = token_hash.to_string();
            return self
                .training_access(&old.id, move |session, _| {
                    if hash(&session.token) != token_hash {
                        return Err(conflict("recovery_superseded"));
                    }
                    credentials(session, 200)
                })
                .await
                .map_err(|e| {
                    if e.0 == 404 {
                        conflict("recovery_superseded")
                    } else {
                        e
                    }
                });
        }
        let save = move |session: &Session, service: &Training| {
            let receipt = Receipt {
                signature: format!("{}/{}", session.attempt, hash(&session.token)),
                id: session.id.clone(),
                expires: Instant::now() + service.ttl,
            };
            let mut registry = service.registry();
            if registry.recoveries.len() >= 256 {
                if let Some(first) = registry
                    .recoveries
                    .iter()
                    .min_by_key(|(_, r)| r.expires)
                    .map(|(k, _)| k.clone())
                {
                    registry.recoveries.remove(&first);
                }
            }
            registry.recoveries.insert(key, receipt);
        };
        if let Some(id) = live {
            return self
                .training_access(&id, move |session, service| {
                    let _lock = lock;
                    if session.attempt != attempt || !session.live() {
                        return Err(attempt_gone());
                    }
                    session.recover(service)?;
                    save(session, service);
                    credentials(session, 200)
                })
                .await;
        }
        let slot = self.reserve().map_err(|_| unavailable())?;
        let job = self.clone();
        self.0
            .workers
            .run(move || {
                let _lock = lock;
                let service = job.training();
                let (row, mut saved) = service.history()?.get(&attempt)?;
                if row["finalized"] == true {
                    return Err(conflict("attempt_finished"));
                }
                if !compatible(s(&saved["engineHash"]), &saved["runtime"]["config"]) {
                    return Err(conflict("attempt_runtime_mismatch"));
                }
                let mut run = Flight::restore(saved["runtime"].take())
                    .map_err(|_| err(422, "history_record_invalid"))?;
                if saved["courseHash"] != run.course.digest {
                    return Err(err(422, "history_record_invalid"));
                }
                run.recover()
                    .map_err(|_| err(422, "history_record_invalid"))?;
                let baseline = Flight::baseline_test(run.course.clone(), false)?;
                let mut session =
                    Session::new(run, baseline, saved["courseReference"].take(), &saved);
                session.created = s(&row["createdAt"]).into();
                session.attempt = attempt;
                session.recording = true;
                session.started = true;
                let _ = session.persist(service, true, false, "recovered");
                session.update(&job.0.runs)?;
                let result = credentials(&session, 200)?;
                save(&session, service);
                service.registry().install(session, slot);
                Ok(result)
            })
            .await
    }
    async fn attempts(&self, rest: &[&str], method: Method, uri: &Uri, body: Body) -> Api {
        let job = self.clone();
        let pool = &self.0.archives;
        if rest.is_empty() && method == Method::GET {
            let q = query(uri);
            return pool
                .run(move || {
                    let active = job.training().registry().active();
                    Ok(ok(&job.training().history()?.list(&q, active)?))
                })
                .await;
        }
        if matches!(rest, ["batch-export" | "batch-delete"]) && method == Method::POST {
            let input = payload(body, 16384, &["records"]).await?;
            let export = rest[0] == "batch-export";
            let lock = self.training().maintenance.clone().lock_owned().await;
            return pool
                .run(move || {
                    let _lock = lock;
                    let active = job.training().registry().active().into_keys().collect();
                    job.training().history()?.batch(&input, export, &active)
                })
                .await;
        }
        let id = rest.first().copied().unwrap_or_default().to_owned();
        if !uuid(&id) {
            return Err(bad("invalid_attempt_id"));
        }
        if matches!(rest, [_, "resume"]) && method == Method::POST {
            return self
                .recover_training(id, payload(body, 8192, &["requestId"]).await?)
                .await;
        }
        let mut lock = None;
        let delete = if rest.len() == 1 && method == Method::DELETE {
            let input = payload(body, 8192, &["expectedRevision"]).await?;
            lock = Some(self.training().maintenance.clone().lock_owned().await);
            Some(u(&input["expectedRevision"]))
        } else {
            None
        };
        let report = matches!(rest, [_, "report"]);
        if delete.is_none() && (method != Method::GET || !report && rest.len() != 1) {
            return Err(missing());
        }
        let live = self.training().registry().summary(&id);
        if let Some(key) = live {
            return self
                .training_access(&key, move |session, service| {
                    let _lock = lock;
                    if !session.live() || session.attempt != id {
                        return Err(attempt_gone());
                    }
                    if let Some(rev) = delete {
                        return Ok(ok(&session.remove(service, rev)?));
                    }
                    Ok(ok(&if report {
                        session.report()
                    } else {
                        session.memory()
                    }))
                })
                .await;
        }
        pool.run(move || {
            let _lock = lock;
            let history = job.training().history()?;
            let result = if let Some(rev) = delete {
                history.remove(&id, rev)?
            } else if report {
                history.report(&id)?
            } else {
                history.summary(&id)?
            };
            Ok(ok(&result))
        })
        .await
    }
    pub(in crate::world) async fn training_http(
        &self,
        parts: &[&str],
        method: Method,
        uri: &Uri,
        headers: &HeaderMap,
        body: Body,
    ) -> Api {
        let job = self.clone();
        let pool = &self.0.archives;
        match (method.as_str(), parts) {
            ("GET", ["presets"]) => {
                return Ok(ok(
                    &json!({"protocol":1,"physics":"kinematic-3d-v1","presets":course::presets()}),
                ))
            }
            ("POST", ["sessions"]) => {
                let input = payload(
                    body,
                    768 << 10,
                    &[
                        "presetId",
                        "draft",
                        "courseRef",
                        "creationKey",
                        "clock",
                        "record",
                        "pageScoped",
                    ],
                )
                .await?;
                return self.create_training(headers, input).await;
            }
            (_, ["sessions", id, rest @ ..]) => {
                return self
                    .session_http(id, rest, method, headers, uri, body)
                    .await
            }
            ("POST", ["replay-baseline"]) => {
                let v = payload(body, 1536 << 10, &["course", "courseHash", "engineHash"]).await?;
                if !compatible(s(&v["engineHash"]), &v["course"]) {
                    return Err(conflict("baseline_engine_mismatch"));
                }
                return self.0.workers.run(move||{
                    let c=Course::presentation(&v["course"]).map_err(|_|err(422,"invalid_replay_course"))?;
                    if c.digest!=v["courseHash"]{return Err(err(422,"baseline_course_mismatch"))}
                    let mut result=Flight::baseline_test(c.clone(),true)?;
                    extend(&mut result,json!({"courseHash":c.digest,"engineHash":v["engineHash"],"generatedEngineHash":ENGINE,
                        "physics":c.raw["flightModel"].as_str().unwrap_or("kinematic-3d-v1")}));
                    Ok(ok(&result))
                }).await;
            }
            (_, ["storage" | "courses" | "attempts" | "course-validation" | "leaderboard", ..]) => {
                self.0.runs.authorize(headers)?
            }
            _ => return Err(missing()),
        }
        match(method.as_str(),parts){
            ("GET",["storage"])=>pool.run(move||Ok(ok(&json!({"history":job.training().history()?.usage()?,"courses":job.training().library()?.usage()?})))).await,
            (_,["attempts",rest @ ..])=>self.attempts(rest,method,uri,body).await,
            ("GET",["leaderboard"])=>{
                let q=query(uri);
                if q.len()!=url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).count(){return Err(bad("invalid_leaderboard_query"))}
                pool.run(move||Ok(ok(&job.training().history()?.leaderboard(&q)?))).await
            }
            ("POST",["course-validation"])=>{
                let v=payload(body,768<<10,&["draft"]).await?;
                self.0.workers.run(move||{
                    let draft=&v["draft"];let p=job.training().prepare(hash(canonical(draft)),||Course::compile(draft,1))?;
                    Ok(ok(&json!({"courseHash":p.course.digest,"baseline":p.baseline,"route":p.course.plan().data})))
                }).await
            }
            ("GET",["courses"])=>pool.run(move||Ok(ok(&job.training().library()?.list()?))).await,
            ("GET",["courses",id,"versions"])=>{
                let id=id.to_string();pool.run(move||Ok(ok(&job.training().library()?.versions(&id)?))).await
            }
            ("GET",["courses",id])=>{
                let id=id.to_string();let q=query(uri);
                let version=q.get("version").map(|v|v.parse::<u64>().ok().filter(|n|(1..=SAFE).contains(n)&&v.bytes().all(|c|c.is_ascii_digit())).ok_or_else(||bad("invalid_course_version"))).transpose()?;
                pool.run(move||Ok(ok(&job.training().library()?.get(&id,version)?))).await
            }
            ("PUT",["courses",id])=>{
                let id=id.to_string();let v=payload(body,768<<10,&["requestId","draft","expectedRevision"]).await?;
                pool.run(move||Ok(ok(&job.training().library()?.save(&id,&v)?))).await
            }
            ("DELETE",["courses",id])=>{
                let id=id.to_string();let v=payload(body,8192,&["expectedRevision"]).await?;
                pool.run(move||Ok(ok(&job.training().library()?.remove(&id,&v)?))).await
            }
            _=>Err(missing())
        }
    }
}
