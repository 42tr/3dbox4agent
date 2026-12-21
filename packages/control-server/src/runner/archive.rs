//! Stream a catalog entry to a staged file. Every chunk is covered by the
//! original report ID. Embedded releases also record the outer file digest.
use super::*;
use crate::artifact::{publish, MAX_BYTES};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use tokio::sync::mpsc;

impl From<io::Error> for ApiError {
    fn from(error: io::Error) -> Self {
        storage_error(error)
    }
}

type Chunks = mpsc::Receiver<Option<Bytes>>;

fn persist(path: PathBuf, id: String, prefix: Vec<u8>, mut input: Chunks) -> Result<String> {
    publish(&path, |file| {
        let mut hash = Sha256::new();
        let mut wrapped = (!prefix.is_empty()).then(Sha256::new);
        let mut size = 0;
        {
            let mut out = BufWriter::with_capacity(64 * 1024, &mut *file);
            if let Some(outer) = &mut wrapped {
                out.write_all(&prefix)?;
                outer.update(&prefix);
            }
            // Only an explicit end marker permits publication. Dropping the
            // request, a transfer error or a failed validation leaves any
            // existing report in place and removes the temporary file.
            while let Some(chunk) = input.blocking_recv().ok_or_else(invalid_world_response)? {
                size += chunk.len();
                if size + prefix.len() + usize::from(wrapped.is_some()) > MAX_BYTES {
                    return Err(invalid_world_response());
                }
                out.write_all(&chunk)?;
                hash.update(&chunk);
                if let Some(outer) = &mut wrapped {
                    outer.update(&chunk);
                }
            }
            if size == 0 || crate::hex(&hash.finalize()) != id {
                return Err(invalid_world_response());
            }
            if let Some(outer) = &mut wrapped {
                out.write_all(b"}")?;
                outer.update(b"}");
            }
            out.flush()?;
        }
        if let Some(outer) = wrapped {
            // Confirm the embedded bytes are a single JSON value. Do not
            // build a second, potentially huge tree for all replay frames.
            file.seek(SeekFrom::Start(prefix.len() as u64))?;
            serde_json::from_reader::<_, serde::de::IgnoredAny>(BufReader::new(
                file.take(size as u64),
            ))
            .map_err(|_| invalid_world_response())?;
            Ok(crate::hex(&outer.finalize()))
        } else {
            Ok(id)
        }
    })
}

pub(super) async fn save(
    mut response: reqwest::Response,
    path: PathBuf,
    report_id: String,
    metadata: Option<Value>,
) -> Result<String> {
    let prefix = match metadata {
        None => Vec::new(),
        Some(metadata) => {
            let mut bytes = serde_json::to_vec(&metadata).map_err(|_| invalid_world_response())?;
            if bytes.pop() != Some(b'}') {
                return Err(invalid_world_response());
            }
            bytes.extend_from_slice(br#","report":"#);
            bytes
        }
    };
    let (send, recv) = mpsc::channel(4);
    let writer = tokio::task::spawn_blocking(move || persist(path, report_id, prefix, recv));
    // A transport error drops the sender without an end marker. Wait for
    // cleanup before allowing a retry against the same destination.
    while let Ok(chunk) = response.chunk().await {
        let done = chunk.is_none();
        if send.send(chunk).await.is_err() || done {
            break;
        }
    }
    drop(send);
    writer
        .await
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "runner_storage_failed"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn chunks(data: &'static [u8], finished: bool) -> Chunks {
        let (tx, rx) = mpsc::channel(3);
        let middle = data.len() / 2;
        tx.try_send(Some(Bytes::from_static(&data[..middle])))
            .unwrap();
        tx.try_send(Some(Bytes::from_static(&data[middle..])))
            .unwrap();
        if finished {
            tx.try_send(None).unwrap();
        }
        rx
    }

    #[test]
    fn validates_complete_content_before_publishing_plain_or_wrapped_replays() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("out");
        let body = br#"{"frames":[{"tick":42}]}"#;
        let id = hex_digest(body);
        let checksum = persist(path.clone(), id.clone(), vec![], chunks(body, true)).unwrap();
        assert_eq!(checksum, id);
        let prefix = br#"{"format":"scene","report":"#.to_vec();
        for (hash, content, complete) in [
            (id.clone(), body.as_slice(), false),
            (id.clone(), b"{}", true),
            (hex_digest(b"{}{}"), b"{}{}", true),
        ] {
            let result = persist(
                path.clone(),
                hash,
                prefix.clone(),
                chunks(content, complete),
            );
            assert!(result.is_err());
            assert_eq!(fs::read(&path).unwrap(), body);
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        let digest = persist(path.clone(), id, prefix, chunks(body, true)).unwrap();
        let data = fs::read(&path).unwrap();
        assert_eq!(digest, hex_digest(&data));
        let parsed: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(parsed["report"]["frames"][0]["tick"], 42);
        fs::remove_dir_all(dir).unwrap();
    }
}
