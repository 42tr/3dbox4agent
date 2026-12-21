use super::{db_error, document::invalid, glb, timestamp, Scene};
use crate::common::*;
use axum::{
    body::Body,
    http::{header, HeaderMap, Uri},
    response::Response,
};
use futures_util::StreamExt;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek, Write},
    sync::Arc,
};
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::io::ReaderStream;
use uuid::Uuid;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};
fn streaming(file: File, permit: OwnedSemaphorePermit) -> Body {
    let mut chunks = ReaderStream::with_capacity(tokio::fs::File::from_std(file), 65536);
    Body::from_stream(async_stream::stream! {
        let _permit=permit;
        while let Some(chunk)=chunks.next().await{yield chunk}
    })
}
impl Scene {
    pub(super) async fn upload(self: &Arc<Self>, h: &HeaderMap, uri: &Uri, body: Body) -> Api {
        if h.get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .is_none_or(|v| !v.eq_ignore_ascii_case("model/gltf-binary"))
        {
            return Err(err(415, "请上传 GLB 文件"));
        }
        let permit = self
            .uploads
            .clone()
            .try_acquire_owned()
            .map_err(|_| err(429, "同时最多处理两个模型，请稍后重试"))?;
        let data = super::bounded(body, glb::MAX).await?;
        let name: String = query(uri)
            .get("name")
            .map(String::as_str)
            .filter(|v| !v.is_empty())
            .unwrap_or("model.glb")
            .chars()
            .take(200)
            .collect();
        let id = Uuid::new_v4().to_string();
        let job = id.clone();
        let app = self.clone();
        self.pool
            .run(move || {
                app.db()
                    .execute("INSERT INTO jobs(id,state) VALUES(?1,'processing')", [&job])
                    .map_err(db_error)?;
                Ok(())
            })
            .await?;
        let job = id.clone();
        let app = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let result = app.inspect(&name, &data);
            let db = app.db();
            let changed = match result {
                Ok(output) => db.execute(
                    "UPDATE jobs SET state='ready',result=?1 WHERE id=?2",
                    params![output.to_string(), job],
                ),
                Err(e) => db.execute(
                    "UPDATE jobs SET state='failed',error=?1 WHERE id=?2",
                    params![e.code(), job],
                ),
            };
            if let Err(e) = changed {
                tracing::error!(%e,"asset result could not be saved")
            }
        });
        Ok(response(202, &json!({"id":id,"state":"processing"})))
    }
    fn inspect(&self, name: &str, raw: &[u8]) -> Api<Value> {
        let metadata = glb::inspect(raw)?;
        let digest = hash(raw);
        let file = self.blob_path(&digest);
        atomic_write(&file, raw).map_err(internal)?;
        self.db()
            .execute(
                "INSERT OR IGNORE INTO assets VALUES(?1,?2,?3,?4)",
                params![digest, name, metadata.to_string(), timestamp()],
            )
            .map_err(db_error)?;
        Ok(json!({"name":name,"digest":digest,"metadata":metadata}))
    }
    pub(super) fn blob(&self, digest: &str, head: bool) -> Api {
        let absent = || err(404, "资产不存在");
        if !hex_id(digest)
            || !self
                .db()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM assets WHERE digest=?1)",
                    [digest],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(db_error)?
        {
            return Err(absent());
        }
        let file = open_blob(self, digest)?;
        let len = file.metadata().map_err(internal)?.len();
        let body = if head {
            Body::empty()
        } else {
            let permit = self
                .downloads
                .clone()
                .try_acquire_owned()
                .map_err(|_| err(503, "asset_download_busy"))?;
            streaming(file, permit)
        };
        Response::builder()
            .header(header::CONTENT_TYPE, "model/gltf-binary")
            .header(header::CONTENT_LENGTH, len)
            .header(
                header::CACHE_CONTROL,
                "private, max-age=31536000, immutable",
            )
            .header(header::ETAG, format!("\"{digest}\""))
            .body(body)
            .map_err(internal)
    }
    pub(super) fn bundle(&self, source: &Value, template: bool) -> Api {
        let permit = self
            .exports
            .clone()
            .try_acquire_owned()
            .map_err(|_| err(503, "asset_download_busy"))?;
        // A seekable, anonymous temporary file avoids retaining the entire ZIP
        // in RAM while a slow browser downloads a large scene.
        let mut writer = ZipWriter::new(tempfile::tempfile_in(&self.dir).map_err(internal)?);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let mut hashes = json!({});
        let mut write_json = |name: &str, value: &Value| -> Api<()> {
            let raw = encode(value);
            writer.start_file(name, options).map_err(internal)?;
            writer.write_all(&raw).map_err(internal)?;
            hashes[name] = hash(raw).into();
            Ok(())
        };
        let (filename, mut manifest, assets) = if template {
            write_json("template.json", source)?;
            let keys: Vec<_> = source["assets"]
                .as_object()
                .ok_or_else(|| invalid("模板资产无效"))?
                .keys()
                .map(String::as_str)
                .collect();
            (
                "object.3dobject",
                json!({"format":"3dbox-object-bundle-v1","id":hash(canonical(source))}),
                keys,
            )
        } else {
            for (key, name) in [
                ("document", "document.json"),
                ("world", "compiled/world.json"),
                ("presentation", "compiled/presentation.json"),
                ("mapping", "compiled/mapping.json"),
            ] {
                write_json(name, &source[key])?
            }
            (
                "scene.3dbox",
                json!({"format":"3dbox-scene-bundle-v2","release":source["manifest"]}),
                array(&source["manifest"]["assetDigests"])
                    .iter()
                    .map(s)
                    .collect(),
            )
        };
        let mut total = 0;
        let mut buffer = [0; 65536];
        for digest in assets {
            let name = format!("assets/{digest}.glb");
            let mut file = open_blob(self, digest)?;
            writer.start_file(&name, options).map_err(internal)?;
            let mut hasher = Sha256::new();
            loop {
                let len = file.read(&mut buffer).map_err(internal)?;
                if len == 0 {
                    break;
                }
                total += len;
                if total > 100 << 20 {
                    return Err(invalid("工程资源总量超过 100 MiB"));
                }
                hasher.update(&buffer[..len]);
                writer.write_all(&buffer[..len]).map_err(internal)?;
            }
            if hex(&hasher.finalize()) != digest {
                return Err(invalid("资产内容摘要不匹配"));
            }
            hashes[name] = digest.into()
        }
        manifest["files"] = hashes;
        writer
            .start_file("manifest.json", options)
            .map_err(internal)?;
        writer.write_all(&encode(&manifest)).map_err(internal)?;
        let mut file = writer.finish().map_err(internal)?;
        let len = file.metadata().map_err(internal)?.len();
        file.rewind().map_err(internal)?;
        Response::builder()
            .header(header::CONTENT_TYPE, "application/zip")
            .header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            )
            .header(header::CONTENT_LENGTH, len)
            .body(streaming(file, permit))
            .map_err(internal)
    }
}
fn open_blob(scene: &Scene, digest: &str) -> Api<File> {
    let absent = || err(404, "资产不存在");
    if !hex_id(digest) {
        return Err(absent());
    }
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(scene.blob_path(digest)).map_err(|_| absent())?;
    let stat = file.metadata().map_err(internal)?;
    if !stat.is_file() || stat.len() > glb::MAX as u64 {
        return Err(absent());
    }
    Ok(file)
}
