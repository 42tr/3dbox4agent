use super::*;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Reference {
    pub scene_id: String,
    pub release_id: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metadata {
    pub scene_id: String,
    pub release_id: String,
    pub world_digest: String,
    pub name: String,
    pub compiler: String,
    pub required_features: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Packet {
    format: String,
    scene_id: String,
    release_id: String,
    world_digest: String,
    compiler: String,
    required_features: Vec<String>,
    viewer_features: Vec<String>,
    #[serde(rename = "releaseJSON")]
    release_json: String,
    #[serde(rename = "worldJSON")]
    world_json: String,
}

fn hash_id(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn scene_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn bad() -> ApiError {
    invalid("runner_scene_release_invalid")
}

impl Reference {
    pub(super) fn valid(&self) -> bool {
        scene_id(&self.scene_id) && hash_id(&self.release_id)
    }
}
impl Packet {
    pub(super) fn verify(&self, reference: &Reference) -> Result<(Metadata, Value)> {
        if !reference.valid()
            || self.format != "3dbox-scene-runtime-v1"
            || self.scene_id != reference.scene_id
            || self.release_id != reference.release_id
            || !hash_id(&self.world_digest)
            || self.compiler != "scene-compiler-v2"
            || self.release_json.len() > 6 * 1024 * 1024
            || self.world_json.len() > 60_000
            || hex_digest(self.release_json.as_bytes()) != self.release_id
            || hex_digest(self.world_json.as_bytes()) != self.world_digest
            || self
                .required_features
                .iter()
                .any(|f| !matches!(f.as_str(), "explicit-agent-spawns" | "task-flow-v1"))
            || self
                .viewer_features
                .iter()
                .any(|f| !matches!(f.as_str(), "gltf-node-visuals-v1" | "scene-hierarchy-v1"))
        {
            return Err(bad());
        }
        let content: Value = serde_json::from_str(&self.release_json).map_err(|_| bad())?;
        let world: Value = serde_json::from_str(&self.world_json).map_err(|_| bad())?;
        let agents = world["agents"].as_array().ok_or_else(bad)?;
        if content["world"] != world
            || content["compiler"] != self.compiler
            || content["document"]["id"] != self.scene_id
            || world["id"] != self.scene_id
            || !matches!(
                content["document"]["format"].as_str(),
                Some("3dbox-scene-document-v1" | "3dbox-scene-document-v2")
            )
            || world.get("taskFlow").is_some() != self.required_features.iter().any(|f| f == "task-flow-v1")
            || agents.iter().any(|a| a.get("spawns").is_some())
                && !self
                    .required_features
                    .iter()
                    .any(|f| f == "explicit-agent-spawns")
        {
            return Err(bad());
        }
        let name = content["document"]["name"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 400)
            .ok_or_else(bad)?
            .to_owned();
        Ok((
            Metadata {
                scene_id: self.scene_id.clone(),
                release_id: self.release_id.clone(),
                world_digest: self.world_digest.clone(),
                name,
                compiler: self.compiler.clone(),
                required_features: self.required_features.clone(),
            },
            world,
        ))
    }
}

pub(crate) struct Source {
    origin: String,
    token: String,
    client: Client,
}
impl Source {
    pub(crate) fn configured() -> anyhow::Result<Option<Arc<Self>>> {
        let origin = env::var("BOX_SCENE_URL").unwrap_or_else(|_| "http://127.0.0.1:8791".into());
        let token = env::var("BOX_SCENE_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| env::var("BOX_RUNNER_OPERATOR_TOKEN").ok())
            .unwrap_or_default();
        if token.trim().is_empty() {
            return Ok(None);
        }
        let url = reqwest::Url::parse(&origin)?;
        anyhow::ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none(),
            "invalid BOX_SCENE_URL"
        );
        Ok(Some(Arc::new(Self {
            origin: origin.trim_end_matches('/').into(),
            token,
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })))
    }
    pub(crate) async fn prepare_evaluation(
        &self,
        source: &str,
        plan: &crate::evaluation_plan::Preparation,
    ) -> anyhow::Result<Value> {
        anyhow::ensure!(hash_id(source), "evaluation_scene_invalid");
        let mut response = self
            .client
            .post(format!(
                "{}/v1/releases/{source}/evaluation-runtime",
                self.origin
            ))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(15))
            .json(plan)
            .send()
            .await
            .context("evaluation_scene_unavailable")?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .context("evaluation_scene_unavailable")?
        {
            anyhow::ensure!(
                bytes.len() + chunk.len() <= 8 * 1024 * 1024,
                "evaluation_scene_too_large"
            );
            bytes.extend_from_slice(&chunk);
        }
        let mut data: Value =
            serde_json::from_slice(&bytes).context("evaluation_scene_unavailable")?;
        if !response.status().is_success() {
            if response.status() == StatusCode::NOT_FOUND {
                anyhow::bail!("evaluation_release_missing");
            }
            let reason = data["error"]
                .as_str()
                .unwrap_or("evaluation_scene_unavailable");
            anyhow::bail!("{}", reason);
        }
        let packet: Packet =
            serde_json::from_value(data["runtime"].take()).context("evaluation_scene_invalid")?;
        let reference = Reference {
            scene_id: plan.scene_id.clone(),
            release_id: packet.release_id.clone(),
        };
        let (metadata, world) = packet
            .verify(&reference)
            .map_err(|_| anyhow::anyhow!("evaluation_scene_invalid"))?;
        anyhow::ensure!(
            data["source_id"] == source && data["changes"].is_object(),
            "evaluation_scene_mismatch"
        );
        Ok(json!({"derived":metadata,"world":world,"changes":data["changes"]}))
    }
    pub(crate) async fn pin_evaluation(&self, source: &str, id: Uuid) -> anyhow::Result<()> {
        anyhow::ensure!(hash_id(source), "evaluation_scene_invalid");
        self.send(Method::PUT, &format!("/v1/releases/{source}/pins/{id}"))
            .await
            .map_err(|_| anyhow::anyhow!("evaluation_pin_failed"))?;
        Ok(())
    }
    async fn send(&self, method: Method, route: &str) -> Result<reqwest::Response> {
        let response = self
            .client
            .request(method, format!("{}{route}", self.origin))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| conflict("runner_scene_service_unavailable"))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(invalid("runner_scene_release_not_found"));
        }
        if !response.status().is_success() {
            return Err(conflict("runner_scene_service_unavailable"));
        }
        Ok(response)
    }
}

impl Broker {
    pub(super) async fn resolve_release(&self, reference: &Reference) -> Result<Metadata> {
        if !reference.valid() {
            return Err(bad());
        }
        let source = self
            .scene_source
            .as_ref()
            .ok_or_else(|| conflict("runner_scene_service_unavailable"))?;
        let mut response = source
            .send(
                Method::GET,
                &format!("/v1/releases/{}/runtime", reference.release_id),
            )
            .await?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| bad())? {
            if bytes.len() + chunk.len() > 7 * 1024 * 1024 {
                return Err(bad());
            }
            bytes.extend_from_slice(&chunk)
        }
        let packet: Packet = serde_json::from_slice(&bytes).map_err(|_| bad())?;
        let (metadata, _) = packet.verify(reference)?;
        let file = self.release_path(&reference.release_id).await;
        tokio::task::spawn_blocking(move || {
            fs::create_dir_all(file.parent().unwrap())?;
            atomic_write(&file, &bytes)
        })
        .await
        .map_err(|_| bad())?
        .map_err(storage_error)?;
        Ok(metadata)
    }
    async fn release_path(&self, digest: &str) -> PathBuf {
        self.store
            .lock()
            .await
            .path
            .join("scene-releases")
            .join(format!("{digest}.json"))
    }
    pub(super) async fn cached_release(&self, metadata: &Metadata) -> Result<Packet> {
        if !(Reference {scene_id:metadata.scene_id.clone(),release_id:metadata.release_id.clone()}).valid(){return Err(bad())}
        let file = self.release_path(&metadata.release_id).await;
        let packet: Packet = tokio::task::spawn_blocking(move || {
            let bytes = fs::read(file)?;
            if bytes.len() > 7 * 1024 * 1024 {
                return Err(std::io::Error::other("scene release too large"));
            }
            serde_json::from_slice(&bytes).map_err(std::io::Error::other)
        })
        .await
        .map_err(|_| bad())?
        .map_err(storage_error)?;
        let (checked, _) = packet.verify(&Reference {
            scene_id: metadata.scene_id.clone(),
            release_id: metadata.release_id.clone(),
        })?;
        if checked != *metadata {
            return Err(bad());
        }
        Ok(packet)
    }
    pub(super) async fn pin_release(
        &self,
        metadata: &Metadata,
        id: Uuid,
        method: Method,
    ) -> Result<()> {
        self.scene_source
            .as_ref()
            .ok_or_else(|| conflict("runner_scene_service_unavailable"))?
            .send(
                method,
                &format!("/v1/releases/{}/pins/{id}", metadata.release_id),
            )
            .await?;
        Ok(())
    }
}

pub(super) async fn get(
    State(broker): State<Broker>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    broker.operator(&headers)?;
    let metadata = broker.store.lock().await.run(id)?
        .scene_release
        .clone()
        .ok_or_else(|| invalid("runner_scene_release_not_found"))?;
    Ok(Json(
        serde_json::to_value(broker.cached_release(&metadata).await?).map_err(|_| bad())?,
    ))
}
