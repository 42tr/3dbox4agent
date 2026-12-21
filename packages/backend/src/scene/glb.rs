//! Bounded GLB inspection. Geometry and texture data remain in the original
//! upload buffer. Only the JSON chunk and small metadata are decoded.
use crate::common::*;
use serde_json::{json, Value};
pub const MAX: usize = 50 << 20;
fn invalid(s: &str) -> ApiError {
    err(422, s)
}
fn le32(data: &[u8], i: usize) -> u32 {
    u32::from_le_bytes(data[i..i + 4].try_into().unwrap())
}
fn image_size(data: &[u8], mime: &str) -> Api<[u32; 2]> {
    if mime == "image/png" {
        if data.len() < 24 || !data.starts_with(b"\x89PNG\r\n\x1a\n") || &data[12..16] != b"IHDR" {
            return Err(invalid("PNG 图片头无效"));
        }
        return Ok([
            u32::from_be_bytes(data[16..20].try_into().unwrap()),
            u32::from_be_bytes(data[20..24].try_into().unwrap()),
        ]);
    }
    if data.len() < 4 || !data.starts_with(&[255, 216]) {
        return Err(invalid("JPEG 图片头无效"));
    }
    let mut pos = 2;
    let int = |p: usize| u16::from_be_bytes([data[p], data[p + 1]]);
    while pos + 4 <= data.len() {
        if data[pos] != 255 {
            return Err(invalid("JPEG 数据无效"));
        }
        while data.get(pos) == Some(&255) {
            pos += 1
        }
        if pos + 3 > data.len() {
            return Err(invalid("JPEG 数据截断"));
        }
        let marker = data[pos];
        pos += 1;
        if matches!(marker, 217 | 218) {
            break;
        }
        if marker == 1 || (208..=215).contains(&marker) {
            continue;
        }
        let len = int(pos) as usize;
        if len < 2 || pos + len > data.len() {
            return Err(invalid("JPEG 数据截断"));
        }
        if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) {
            if len < 7 {
                break;
            }
            return Ok([int(pos + 5).into(), int(pos + 3).into()]);
        }
        pos += len;
    }
    Err(invalid("无法读取 JPEG 尺寸"))
}
fn read(data: &[u8]) -> Api<(Value, Option<&[u8]>)> {
    if !(20..=MAX).contains(&data.len()) {
        return Err(invalid("GLB 文件大小无效，最大 50 MiB"));
    }
    if &data[0..4] != b"glTF" || le32(data, 4) != 2 || le32(data, 8) as usize != data.len() {
        return Err(invalid("需要有效的 glTF 2.0 二进制 GLB 文件"));
    }
    let mut pos = 12;
    let mut doc = None;
    let mut bin = None;
    while pos < data.len() {
        if pos + 8 > data.len() {
            return Err(invalid("GLB 数据块截断"));
        }
        let len = le32(data, pos) as usize;
        let kind = le32(data, pos + 4);
        pos += 8;
        if len % 4 != 0 || pos + len > data.len() {
            return Err(invalid("GLB 数据块长度无效"));
        }
        let slice = &data[pos..pos + len];
        match kind {
            0x4e4f534a => {
                if pos != 20 || len > 4 << 20 {
                    return Err(invalid("GLB JSON 数据块无效"));
                }
                doc = Some(
                    serde_json::from_slice(slice).map_err(|_| invalid("GLB JSON 数据块无效"))?,
                );
            }
            0x004e4942 => {
                if bin.replace(slice).is_some() {
                    return Err(invalid("GLB 二进制数据块重复"));
                }
            }
            _ => return Err(invalid("不支持的 GLB 数据块")),
        }
        pos += len
    }
    Ok((doc.ok_or_else(|| invalid("不支持的 glTF 版本"))?, bin))
}
fn hierarchy(nodes: &[Value]) -> Api<()> {
    let invalid_node = || invalid("GLB 节点引用无效或存在层级环");
    let mut parents = vec![None; nodes.len()];
    for (index, node) in nodes.iter().enumerate() {
        if !node.is_object() || node.get("children").is_some_and(|v| !v.is_array()) {
            return Err(invalid_node());
        }
        for child in array(&node["children"]) {
            let child = child
                .as_u64()
                .filter(|&n| n < nodes.len() as u64)
                .ok_or_else(invalid_node)? as usize;
            if parents[child].replace(index).is_some() {
                return Err(invalid("GLB 节点不能属于多个父级"));
            }
        }
    }
    for start in 0..nodes.len() {
        let mut next = parents[start];
        let mut depth = 0;
        while let Some(parent) = next {
            if start == parent {
                return Err(invalid_node());
            }
            depth += 1;
            if depth > 128 {
                return Err(invalid("GLB 节点层级过深"));
            }
            next = parents[parent]
        }
    }
    Ok(())
}
pub fn inspect(data: &[u8]) -> Api<Value> {
    let (doc, bin) = read(data)?;
    if doc["asset"]["version"] != "2.0" {
        return Err(invalid("不支持的 glTF 版本"));
    }
    for e in array(&doc["extensionsRequired"]) {
        if !matches!(
            s(e),
            "KHR_materials_unlit"
                | "KHR_texture_transform"
                | "KHR_materials_clearcoat"
                | "KHR_materials_transmission"
                | "KHR_materials_ior"
                | "KHR_materials_specular"
                | "KHR_materials_sheen"
                | "KHR_materials_emissive_strength"
                | "KHR_materials_volume"
                | "KHR_materials_iridescence"
                | "KHR_materials_anisotropy"
                | "KHR_mesh_quantization"
        ) {
            return Err(invalid(&format!(
                "当前导入器不支持所需扩展：{}；请导出未压缩的 GLB",
                s(e)
            )));
        }
    }
    for key in [
        "nodes",
        "meshes",
        "accessors",
        "materials",
        "textures",
        "images",
        "bufferViews",
        "buffers",
        "extensionsRequired",
        "animations",
    ] {
        if doc.get(key).is_some_and(|v| {
            !v.is_array() || array(v).len() > if key == "nodes" { 10_000 } else { 20_000 }
        }) {
            return Err(invalid(&format!("GLB {key} 数量超限")));
        }
    }
    let buffers = array(&doc["buffers"]);
    let images = array(&doc["images"]);
    if buffers.len() > 1 || buffers.iter().chain(images).any(|v| v.get("uri").is_some()) {
        return Err(invalid("GLB 必须嵌入所有图片和缓冲数据，不能引用外部文件"));
    }
    if let Some(buffer) = buffers.first() {
        if bin.is_none_or(|b| {
            buffer["byteLength"]
                .as_u64()
                .is_none_or(|len| !(b.len().saturating_sub(3)..=b.len()).contains(&(len as usize)))
        }) {
            return Err(invalid("GLB 缓冲数据长度不匹配"));
        }
    }
    let mut views = vec![];
    for view in array(&doc["bufferViews"]) {
        let bounds = || invalid("GLB 缓冲视图越界");
        let start = view
            .get("byteOffset")
            .map_or(Some(0), Value::as_u64)
            .ok_or_else(bounds)?;
        let len = view["byteLength"].as_u64().ok_or_else(bounds)?;
        if view["buffer"] != 0 {
            return Err(bounds());
        }
        let end = start.checked_add(len).ok_or_else(bounds)?;
        views.push(
            bin.and_then(|buf| buf.get(start as usize..end as usize))
                .ok_or_else(bounds)?,
        );
    }
    let mut vertices = 0;
    for accessor in array(&doc["accessors"]) {
        vertices += accessor["count"]
            .as_u64()
            .filter(|&n| n <= 2_000_000)
            .ok_or_else(|| invalid("GLB 顶点或索引数量超限"))?;
        if accessor
            .get("bufferView")
            .is_some_and(|n| n.as_u64().is_none_or(|n| n >= views.len() as u64))
        {
            return Err(invalid("GLB 属性引用无效"));
        }
    }
    if vertices > 8_000_000 {
        return Err(invalid("GLB 属性数据总量超限"));
    }
    let mut pixels = 0;
    for image in images {
        let mime = s(&image["mimeType"]);
        let payload = image["bufferView"]
            .as_u64()
            .and_then(|v| views.get(v as usize))
            .filter(|_| matches!(mime, "image/png" | "image/jpeg"))
            .ok_or_else(|| invalid("首期仅支持 GLB 内嵌 PNG 或 JPEG 纹理"))?;
        let [x, y] = image_size(payload, mime)?;
        if !(1..=4096).contains(&x) || !(1..=4096).contains(&y) {
            return Err(invalid("纹理尺寸超限，单边最大 4096 像素"));
        }
        pixels += x * y;
        if pixels > 32 * 1024 * 1024 {
            return Err(invalid("纹理解码总量超过 128 MiB，请减少纹理数量或分辨率"));
        }
    }
    let nodes = array(&doc["nodes"]);
    hierarchy(nodes)?;
    let materials = array(&doc["materials"]).len();
    let mut warnings = Vec::new();
    if materials > 64 {
        warnings.push("材质较多，建议合并以降低绘制开销")
    }
    if vertices > 500000 {
        warnings.push("模型数据较多，建议简化后用于批量实例")
    }
    let animations: Vec<_> = array(&doc["animations"])
        .iter()
        .map(|a| {
            a["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("未命名动画")
        })
        .collect();
    Ok(
        json!({"bytes":data.len(),"nodes":nodes.len(),"meshes":array(&doc["meshes"]).len(),"materials":materials,"textures":images.len(),"accessorElements":vertices,"animations":animations,"warnings":warnings}),
    )
}
