//! JSON permits isolated UTF-16 code units (older JS clients send these in
//! messages). A Rust String cannot contain one. Internally escape each unit
//! as a marker and private-use character, doubling literal markers on input.
//! The wire formatter emits the original JSON escape. Ordinary UTF-8 stays
//! on serde_json's fast path without allocating a second input buffer.
use serde_json::Value;
use std::io::Write;

const MARK: char = '\u{fdd0}';
const MARK_BYTES: &[u8] = "\u{fdd0}".as_bytes();
const OFFSET: u32 = 0xe000 - 0xd800;
fn unit(s: &[u8]) -> Option<u16> {
    let hex = s.strip_prefix(b"\\u")?.get(..4)?;
    if !hex.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
}
pub fn decode(data: &[u8]) -> serde_json::Result<Value> {
    if memchr::memmem::find(data, MARK_BYTES).is_none()
        && memchr::memmem::find(data, b"\\u").is_none()
    {
        return serde_json::from_slice(data);
    }
    let mut out = Vec::new();
    let mut i = 0;
    let mut start = 0;
    while i < data.len() {
        let rest = &data[i..];
        let (size, escaped) = if rest.starts_with(MARK_BYTES) {
            (MARK_BYTES.len(), MARK)
        } else if rest[0] == b'\\' {
            match unit(rest) {
                Some(0xfdd0) => (6, MARK),
                Some(0xd800..=0xdbff) if matches!(unit(&rest[6..]), Some(0xdc00..=0xdfff)) => {
                    i += 12;
                    continue;
                }
                Some(code @ 0xd800..=0xdfff) => (6, char::from_u32(code as u32 + OFFSET).unwrap()),
                Some(_) => {
                    i += 6;
                    continue;
                }
                None => {
                    i += 2;
                    continue;
                }
            }
        } else {
            i += 1;
            continue;
        };
        out.extend_from_slice(&data[start..i]);
        out.extend_from_slice(MARK_BYTES);
        out.extend_from_slice(escaped.encode_utf8(&mut [0; 4]).as_bytes());
        i += size;
        start = i;
    }
    if start == 0 {
        return serde_json::from_slice(data);
    }
    out.extend_from_slice(&data[start..]);
    serde_json::from_slice(&out)
}
pub fn escaped(value: &str) -> bool {
    value.contains(MARK)
}
pub fn write<W: Write + ?Sized>(out: &mut W, mut v: &str) -> std::io::Result<()> {
    while let Some(i) = v.find(MARK) {
        out.write_all(&v.as_bytes()[..i])?;
        v = &v[i + MARK.len_utf8()..];
        match v.chars().next() {
            Some(c @ '\u{e000}'..='\u{e7ff}') => {
                write!(out, "\\u{:04x}", c as u32 - OFFSET)?;
                v = &v[c.len_utf8()..]
            }
            c => {
                out.write_all(MARK_BYTES)?;
                if c == Some(MARK) {
                    v = &v[MARK.len_utf8()..]
                }
            }
        }
    }
    out.write_all(v.as_bytes())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::common::encode;
    #[test]
    fn round_trip() {
        let json =
            r#"["\uD800","\uDC04","\uD83D\uDE01","\\ud802","\ufdd0\ue010","你好","\ufdd0\ud800"]"#;
        let v = decode(json.as_bytes()).unwrap();
        assert_eq!(v[2], "😁");
        let out = encode(&v);
        assert_eq!(decode(&out).unwrap(), v);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            format!(
                r#"["\ud800","\udc04","😁","\\ud802","{MARK}{}","你好","{MARK}\ud800"]"#,
                '\u{e010}'
            )
        );
        assert!(decode(br#""\u0xx0""#).is_err());
    }
}
