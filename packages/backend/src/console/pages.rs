use crate::common::*;
use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap},
    response::Response,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{write::GzEncoder, Compression};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, Metadata},
    io,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};
use tokio::sync::Mutex;
use tokio_util::io::ReaderStream;
use url::Url;

const LOGIN: &str = include_str!("../../../console/static/login.html");
const DEPLOY_CSS: &str = include_str!("../../../console/static/deployment.css");
static CSP: LazyLock<String> = LazyLock::new(|| {
    let digest = |tag: &str| {
        let section = LOGIN
            .split_once(&format!("<{tag}>"))
            .unwrap()
            .1
            .split_once(&format!("</{tag}>"))
            .unwrap()
            .0;
        STANDARD.encode(Sha256::digest(section.as_bytes()))
    };
    format!("default-src 'none'; script-src 'sha256-{}'; style-src 'sha256-{}'; connect-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",digest("script"),digest("style"))
});
pub(super) fn client_download(source: &'static str, attachment: &'static str) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_DISPOSITION, attachment)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(source))
        .unwrap()
}

fn html(text: impl Into<Body>, len: u64) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_LENGTH, len)
        .body(text.into())
        .unwrap()
}
pub fn login() -> Response {
    let mut out = html(LOGIN, LOGIN.len() as u64);
    out.headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    out.headers_mut()
        .insert(header::CONTENT_SECURITY_POLICY, CSP.parse().unwrap());
    out
}
fn escape(t: &str) -> String {
    t.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
fn page(info: &Value) -> Bytes {
    let repo = Url::parse(s(&info["repository"]))
        .ok()
        .filter(|u| u.scheme() == "https" && u.username().is_empty() && u.password().is_none());
    let repo = repo
        .as_ref()
        .map_or("https://github.com/42tr/3dbox4agent", |u| {
            u.as_str().trim_end_matches('/')
        });
    let link = |sha: &str| {
        if sha.is_empty() {
            escape(repo)
        } else {
            escape(&format!(
                "{repo}/commit/{}",
                url::form_urlencoded::byte_serialize(sha.as_bytes()).collect::<String>()
            ))
        }
    };
    let mut items = String::new();
    for (i, c) in array(&info["commits"]).iter().enumerate() {
        let sha = s(&c["sha"]);
        let short = sha.chars().take(12).collect::<String>();
        let short = escape(c["shortSha"].as_str().unwrap_or(&short));
        let subject = escape(s(&c["subject"]));
        let author = escape(s(&c["author"]));
        let date = escape(s(&c["authoredAt"]));
        let body = if s(&c["body"]).is_empty() {
            String::new()
        } else {
            format!("<pre>{}</pre>", escape(s(&c["body"])))
        };
        items.push_str(&format!(r#"<li class="commit"><div class="number">{}</div><div class="details"><h3>{subject}</h3>{body}
<p>{author} · <time datetime="{date}">{date}</time></p>
<p><code>{short}</code> · <a href="{}" target="_blank" rel="noopener noreferrer">在 GitHub 查看提交 ↗</a></p></div></li>"#,i+1,link(sha)));
    }
    let list = if items.is_empty() {
        r#"<p class="empty">此构建未包含提交记录。</p>"#.into()
    } else {
        format!("<ol>{items}</ol>")
    };
    let sha = s(&info["commit"]);
    let current = if sha.is_empty() {
        "未提供".to_string()
    } else {
        escape(sha)
    };
    let branch = escape(info["branch"].as_str().unwrap_or("main"));
    format!(r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>3dbox4agent · 当前部署版本</title><style>{DEPLOY_CSS}</style></head><body><main>
<h1>当前部署版本</h1><p><a href="{}" target="_blank" rel="noopener noreferrer">42tr/3dbox4agent</a> · {branch} 分支</p>
<section class="current"><span>部署提交 SHA</span><a href="{}" target="_blank" rel="noopener noreferrer"><code>{current}</code></a></section>
<h2>最近 3 次提交</h2>{list}<p>此页面显示生成部署镜像时的版本信息。<br><a href="/deployment.json">查看 JSON 数据</a> · <a href="/control/world/health">健康检查</a></p>
</main></body></html>"#,escape(repo),link(sha)).into()
}
// Weak validators allow a single build to be revalidated across transfer
// encodings. Use the metadata of the opened file, never a second path lookup
// after the build may already have been replaced.
fn index_tag(source: &Metadata) -> String {
    #[cfg(unix)]
    let file_id = std::os::unix::fs::MetadataExt::ino(source);
    #[cfg(not(unix))]
    let file_id = 0;
    let modified = source
        .modified()
        .ok()
        .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |v| v.as_nanos());
    format!("W/\"{file_id:x}-{modified:x}-{:x}\"", source.len())
}

fn revalidate(
    mut response: Response,
    headers: &HeaderMap,
    tag: &str,
    cache: &'static str,
) -> Response {
    let matches = headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .any(|v| v == "*" || v.trim_start_matches("W/") == tag.trim_start_matches("W/"));
    if matches {
        response = Response::builder().status(304).body(Body::empty()).unwrap();
    }
    let h = response.headers_mut();
    h.insert(header::ETAG, tag.parse().unwrap());
    h.insert(header::CACHE_CONTROL, cache.parse().unwrap());
    response
}

// The two public servers expose only the content-addressed files emitted by
// the lunar loader, never a general-purpose directory or the Console data dir.
pub async fn lunar_asset(index: &Path, name: &str, h: &HeaderMap) -> Api {
    let (hash, ext) = name.split_once('.').ok_or_else(missing)?;
    if hash.len() != 8
        || !hash
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return Err(missing());
    }
    let mime = match ext {
        "glb" => "model/gltf-binary",
        "png" => "image/png",
        _ => return Err(missing()),
    };
    let directory = index.with_file_name("lunar");
    if !tokio::fs::symlink_metadata(&directory)
        .await
        .is_ok_and(|v| v.is_dir())
    {
        return Err(missing());
    }
    let path = directory.join(name);
    if !tokio::fs::symlink_metadata(&path)
        .await
        .is_ok_and(|v| v.is_file())
    {
        return Err(missing());
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.open(&path).await.map_err(|_| missing())?;
    let info = file.metadata().await.map_err(|_| missing())?;
    if !info.is_file() {
        return Err(missing());
    }
    let out = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, info.len())
        .body(Body::from_stream(ReaderStream::with_capacity(file, 65536)))
        .unwrap();
    Ok(revalidate(
        out,
        h,
        &format!("\"{name}\""),
        "public, max-age=31536000, immutable",
    ))
}

pub async fn plain_index(path: &Path, h: &HeaderMap) -> Api {
    let file = tokio::fs::File::open(path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            err(503, "console_not_built")
        } else {
            internal(e)
        }
    })?;
    let source = file.metadata().await.map_err(internal)?;
    let out = html(
        Body::from_stream(ReaderStream::with_capacity(file, 65536)),
        source.len(),
    );
    Ok(revalidate(out, h, &index_tag(&source), "no-cache"))
}
struct Compressed {
    source: Metadata,
    bytes: Bytes,
}
impl Compressed {
    fn load(path: &Path) -> io::Result<Self> {
        let mut file = File::open(path)?;
        let source = file.metadata()?;
        let mut gzip = GzEncoder::new(Vec::new(), Compression::new(6));
        io::copy(&mut file, &mut gzip)?;
        Ok(Self {
            source,
            bytes: gzip.finish()?.into(),
        })
    }
    fn matches(&self, current: &Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if self.source.ino() != current.ino() || self.source.dev() != current.dev() {
                return false;
            }
        }
        self.source.len() == current.len() && self.source.modified().ok() == current.modified().ok()
    }
}

pub struct Pages {
    path: PathBuf,
    gzip: Arc<Mutex<Compressed>>,
    deploy: Bytes,
    info: Bytes,
}
impl Pages {
    pub fn load() -> anyhow::Result<Self> {
        let path = data_path("BOX_CONSOLE_HTML", "packages/console/dist/index.html");
        let metadata = data_path("BOX_DEPLOYMENT_INFO", "deployment-info.json");
        let mut info: Value = serde_json::from_slice(&std::fs::read(metadata)?)?;
        let commits = info
            .get_mut("commits")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| anyhow::anyhow!("Deployment info must contain a commits array"))?;
        commits.truncate(3);
        let gzip = Arc::new(Mutex::new(Compressed::load(&path)?));
        Ok(Self {
            path,
            gzip,
            deploy: page(&info),
            info: encode(&info).into(),
        })
    }
    pub fn deployment(&self, json: bool) -> Response {
        if json {
            json_bytes(200, self.info.clone())
        } else {
            html(self.deploy.clone(), self.deploy.len() as u64)
        }
    }
    pub async fn asset(&self, name: &str, h: &HeaderMap) -> Api {
        lunar_asset(&self.path, name, h).await
    }
    async fn compressed(&self) -> Api<(Bytes, String)> {
        let current = tokio::fs::metadata(&self.path).await.map_err(internal)?;
        let mut cached = self.gzip.clone().lock_owned().await;
        if cached.matches(&current) {
            return Ok((cached.bytes.clone(), index_tag(&cached.source)));
        }
        // The UI build replaces index.html atomically. Keep the lock inside
        // the blocking task even when the request that noticed it is cancelled.
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            *cached = Compressed::load(&path).map_err(internal)?;
            Ok((cached.bytes.clone(), index_tag(&cached.source)))
        })
        .await
        .map_err(internal)?
    }
    pub async fn index(&self, h: &HeaderMap) -> Api {
        let gzip = h
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(',').any(|v| {
                    let mut fields = v.trim().split(';');
                    fields
                        .next()
                        .is_some_and(|k| k.trim().eq_ignore_ascii_case("gzip"))
                        && !fields.any(|q| {
                            q.trim()
                                .strip_prefix("q=")
                                .and_then(|v| v.parse::<f64>().ok())
                                == Some(0.)
                        })
                })
            });
        let mut out = if gzip {
            let (bytes, tag) = self.compressed().await?;
            let length = bytes.len() as u64;
            let mut out = html(bytes, length);
            out.headers_mut()
                .insert(header::CONTENT_ENCODING, "gzip".parse().unwrap());
            revalidate(out, h, &tag, "no-cache")
        } else {
            plain_index(&self.path, h).await?
        };
        out.headers_mut()
            .insert(header::VARY, "accept-encoding".parse().unwrap());
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use flate2::read::GzDecoder;
    use std::{fs, io::Read};

    #[tokio::test]
    async fn concurrent_readers_share_the_rebuilt_index() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.html");
        fs::write(&path, b"old page").unwrap();
        let pages = Pages {
            gzip: Arc::new(Mutex::new(Compressed::load(&path).unwrap())),
            path: path.clone(),
            deploy: Bytes::new(),
            info: Bytes::new(),
        };
        let (old, old_tag) = pages.compressed().await.unwrap();
        let replacement = dir.path().join("new.html");
        let expected = "updated page".repeat(8192);
        fs::write(&replacement, &expected).unwrap();
        fs::rename(replacement, path).unwrap();
        let readers = futures_util::future::join_all((0..16).map(|_| pages.compressed())).await;
        let (bytes, tag) = readers[0].as_ref().unwrap();
        assert_ne!(tag, &old_tag);
        assert_ne!(bytes.as_ptr(), old.as_ptr());
        assert!(readers
            .iter()
            .all(|v| v.as_ref().unwrap().0.as_ptr() == bytes.as_ptr()));
        let mut data = String::new();
        GzDecoder::new(&bytes[..])
            .read_to_string(&mut data)
            .unwrap();
        assert_eq!(data, expected);
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, tag.parse().unwrap());
        headers.insert(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        let unchanged = pages.index(&headers).await.unwrap();
        assert_eq!(unchanged.status(), 304);
        assert_eq!(unchanged.headers()[header::ETAG], tag.as_str());
        assert_eq!(unchanged.headers()[header::VARY], "accept-encoding");
        assert!(to_bytes(unchanged.into_body(), 0).await.unwrap().is_empty());
        headers.insert(header::IF_NONE_MATCH, old_tag.parse().unwrap());
        headers.insert(header::ACCEPT_ENCODING, "gzip;q=0".parse().unwrap());
        let uncompressed = pages.index(&headers).await.unwrap();
        assert_eq!(uncompressed.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(uncompressed.headers()[header::ETAG], tag.as_str());
        assert!(!uncompressed
            .headers()
            .contains_key(header::CONTENT_ENCODING));
        assert_eq!(
            to_bytes(uncompressed.into_body(), expected.len())
                .await
                .unwrap(),
            expected
        );
    }
}
