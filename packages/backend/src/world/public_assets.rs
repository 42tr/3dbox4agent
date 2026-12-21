//! Public policy examples are named in a small manifest. Validate before
//! sending headers, then stream from the same descriptor instead of buffering
//! an entire replay for each browser.
use crate::common::*;
use axum::{body::Body, http::header, response::Response};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek},
    path::Path,
};
use tokio::io::AsyncReadExt;
use tokio_util::io::ReaderStream;

const LIMIT: u64 = 50 << 20;
const MANIFEST: &str = "policy-acceptance-public-codex.json";

pub fn matches(path: &str) -> bool {
    path.strip_prefix("/policy-acceptance-codex-")
        .and_then(|v| v.strip_suffix(".json"))
        .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}
fn file(path: &Path, limit: u64) -> Option<File> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    (meta.is_file() && meta.len() <= limit).then_some(file)
}
fn checked(root: &Path, name: &str) -> Option<(File, u64)> {
    let mut manifest = vec![];
    file(&root.join(MANIFEST), 16384)?
        .take(16385)
        .read_to_end(&mut manifest)
        .ok()?;
    if manifest.len() > 16384 {
        return None;
    }
    let refs: Value = serde_json::from_slice(&manifest).ok()?;
    let entry = &refs["files"][name];
    let size = entry["bytes"]
        .as_u64()
        .filter(|n| (1..=LIMIT).contains(n))?;
    let expected = entry["sha256"].as_str().filter(|v| hex_id(v))?;
    let mut source = file(&root.join(name), size)?;
    if source.metadata().ok()?.len() != size {
        return None;
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 65536];
    let mut remaining = size;
    while remaining > 0 {
        let take = buffer.len().min(remaining as usize);
        source.read_exact(&mut buffer[..take]).ok()?;
        digest.update(&buffer[..take]);
        remaining -= take as u64;
    }
    if hex(&digest.finalize()) != expected {
        return None;
    }
    source.rewind().ok()?;
    Some((source, size))
}
pub async fn serve(pool: &Pool, path: &str, head: bool) -> Api {
    let name = path[1..].to_owned();
    let (file, size) = pool
        .run(move || {
            checked(Path::new("examples/experiments"), &name)
                .ok_or_else(|| err(404, "experiment_asset_not_available"))
        })
        .await?;
    let body = if head {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(
            tokio::fs::File::from_std(file).take(size),
            65536,
        ))
    };
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CONTENT_LENGTH, size)
        .body(body)
        .unwrap())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_manifested_regular_files_with_matching_content() {
        let dir = tempfile::tempdir().unwrap();
        let file = "policy-acceptance-codex-example.json";
        assert!(matches(&format!("/{file}")));
        assert!(!matches("/policy-acceptance-codex-../example.json"));
        let bytes = b"{}";
        let manifest = serde_json::json!({"files":{(file):{"bytes":2,"sha256":hash(bytes)}}});
        let path = dir.path().join(file);
        fs::write(dir.path().join(MANIFEST), encode(&manifest)).unwrap();
        fs::write(&path, bytes).unwrap();
        assert_eq!(checked(dir.path(), file).unwrap().1, 2);
        fs::write(&path, b"[]").unwrap();
        assert!(checked(dir.path(), file).is_none());
        #[cfg(unix)]
        {
            let target = dir.path().join("target");
            fs::write(&target, bytes).unwrap();
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(target, &path).unwrap();
            assert!(checked(dir.path(), file).is_none());
        }
    }
}
