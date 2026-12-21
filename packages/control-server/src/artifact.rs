//! Serve immutable JSON files without allocating a second copy of a replay.
//! The download holds its slot through the last chunk (or early disconnect).
use axum::{
    body::Body,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
};
use tokio::sync::Semaphore;
use tokio_util::io::ReaderStream;

const CHUNK: usize = 64 * 1024;
pub(crate) const MAX_BYTES: usize = 50 * 1024 * 1024;
static DOWNLOADS: Semaphore = Semaphore::const_new(16);

// All publication happens in a blocking worker. Keep the original file in
// place until the new one has passed validation and the durable write.
pub(crate) fn publish<T, E: From<io::Error>>(
    path: &Path,
    write: impl FnOnce(&mut File) -> Result<T, E>,
) -> Result<T, E> {
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    let result = (|| {
        let result = write(&mut file)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        #[cfg(unix)]
        File::open(path.parent().expect("artifact parent"))?.sync_all()?;
        Ok(result)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    publish(path, |file| file.write_all(bytes))
}

struct Checked<'a> {
    file: &'a mut File,
    remaining: usize,
    hash: Sha256,
}
impl Write for Checked<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.remaining {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "archive_too_large",
            ));
        }
        let n = self.file.write(bytes)?;
        self.remaining -= n;
        self.hash.update(&bytes[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

pub(crate) fn write_report(
    path: &Path,
    encode: impl FnOnce(&mut dyn Write) -> anyhow::Result<()>,
) -> anyhow::Result<String> {
    publish(path, |file| {
        let mut out = Checked {
            file,
            remaining: MAX_BYTES,
            hash: Sha256::new(),
        };
        let mut buffer = BufWriter::with_capacity(CHUNK, &mut out);
        encode(&mut buffer)?;
        buffer.flush()?;
        drop(buffer);
        Ok(crate::hex(&out.hash.finalize()))
    })
}

fn open(path: PathBuf, checksum: Option<String>) -> io::Result<(File, u64)> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_BYTES as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if let Some(expected) = checksum {
        // Validate before sending any bytes, then stream the same open file.
        // Published reports are never edited in place.
        let mut hash = Sha256::new();
        let mut buf = vec![0; CHUNK];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        if crate::hex(&hash.finalize()) != expected {
            return Err(io::ErrorKind::InvalidData.into());
        }
        file.rewind()?;
    }
    Ok((file, meta.len()))
}

pub(crate) async fn download(path: PathBuf, checksum: Option<String>) -> io::Result<Response> {
    let Ok(slot) = DOWNLOADS.try_acquire() else {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [
                (header::CACHE_CONTROL, "no-store"),
                (header::RETRY_AFTER, "1"),
            ],
            Json(json!({"error":"report_busy","code":"report_busy","retryable":true})),
        )
            .into_response());
    };
    let (slot, (file, length)) =
        tokio::task::spawn_blocking(move || open(path, checksum).map(|result| (slot, result)))
            .await
            .map_err(io::Error::other)??;
    let input = ReaderStream::with_capacity(tokio::fs::File::from_std(file), CHUNK);
    let body = Body::from_stream(async_stream::stream! {
        let _slot = slot;
        for await chunk in input { yield chunk; }
    });
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, length)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use std::fs;

    #[test]
    fn aborted_encoder_never_replaces_an_existing_report() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("report.json");
        let bytes = serde_json::to_vec(&json!({"frames":["f".repeat(CHUNK * 2)]})).unwrap();
        let checksum = write_report(&path, |out| {
            for part in bytes.chunks(511) {
                out.write_all(part)?;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(checksum, crate::hex(&Sha256::digest(&bytes)));
        let result = write_report(&path, |out| {
            out.write_all(&bytes[..CHUNK + 10])?;
            anyhow::bail!("incomplete frames")
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn verifies_before_responding_and_releases_cancelled_downloads() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("report.json");
        let bytes = serde_json::to_vec(&json!({"data":"x".repeat(CHUNK * 3)})).unwrap();
        fs::write(&path, &bytes).unwrap();
        let checksum = crate::hex(&Sha256::digest(&bytes));
        let reply = download(path.clone(), Some(checksum.clone()))
            .await
            .unwrap();
        assert_eq!(
            reply.headers()[header::CONTENT_LENGTH],
            bytes.len().to_string()
        );
        assert_eq!(
            to_bytes(reply.into_body(), bytes.len()).await.unwrap(),
            bytes
        );
        let mut waiting = Vec::new();
        for _ in 0..16 {
            waiting.push(download(path.clone(), None).await.unwrap());
        }
        assert_eq!(download(path.clone(), None).await.unwrap().status(), 429);
        drop(waiting);
        fs::write(&path, b"{}").unwrap();
        assert_eq!(
            download(path.clone(), Some(checksum))
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(download(path, None).await.unwrap().status(), 200);
        fs::remove_dir_all(dir).unwrap();
    }
}
