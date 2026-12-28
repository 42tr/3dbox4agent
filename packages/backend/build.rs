use sha2::{Digest, Sha256};
use std::{fs, path::Path};

// Fingerprint the code and data used to resume a journal, independent of
// installation location and of unrelated edits to the browser bundle.
fn hash_tree(path: &Path, h: &mut Sha256) -> std::io::Result<()> {
    if path.is_dir() {
        let mut files = fs::read_dir(path)?
            .map(|e| e.map(|v| v.path()))
            .collect::<Result<Vec<_>, _>>()?;
        files.sort();
        for file in files {
            hash_tree(&file, h)?
        }
    } else {
        h.update(path.to_string_lossy().as_bytes());
        h.update([0]);
        let bytes = fs::read(path)?;
        h.update((bytes.len() as u64).to_be_bytes());
        h.update(bytes);
    }
    Ok(())
}
// Older SDKs and the browser verify these individual file digests when
// comparing policy reports. They describe the matching client/reference
// sources as well as the running Rust engine. No JS is loaded by the server.
fn source_manifest() -> Result<(), Box<dyn std::error::Error>> {
    let mut entries = std::collections::BTreeMap::new();
    let mut add = |label: &str, path: &str| -> std::io::Result<()> {
        println!("cargo:rerun-if-changed={path}");
        let digest = Sha256::digest(fs::read(path)?);
        entries.insert(
            label.to_owned(),
            digest
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
        );
        Ok(())
    };
    let physics = "../world/native/physics";
    for entry in fs::read_dir(format!("{physics}/src"))? {
        let entry = entry?;
        if entry.path().extension().and_then(|e| e.to_str()) == Some("rs") {
            let file = entry
                .file_name()
                .into_string()
                .map_err(|_| "invalid source filename")?;
            add(
                &format!("rust/physics/src/{file}"),
                &format!("{physics}/src/{file}"),
            )?;
        }
    }
    add("rust/physics/Cargo.toml", &format!("{physics}/Cargo.toml"))?;
    add("packages/backend/Cargo.lock", "Cargo.lock")?;
    add("src/engine.js", "../world/src/world-core.js")?;
    for file in [
        "src/recording-context.js",
        "src/navigation.js",
        "src/sensors.js",
        "src/elevation.js",
        "src/thermal.js",
        "src/materials.js",
        "src/relay.js",
        "server/physics.js",
        "server/rust-navigation.js",
        "server/world-server.js",
    ] {
        add(file, &format!("../world/{file}"))?;
    }
    add("package-lock.json", "../../package-lock.json")?;
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("source_hashes.rs"),
        format!("&{:?}", entries.into_iter().collect::<Vec<_>>()),
    )?;
    Ok(())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    source_manifest()?;
    let mut digest = Sha256::new();
    for source in [
        "Cargo.lock",
        "Cargo.toml",
        "src/common.rs",
        "src/unicode.rs",
        "src/world/mod.rs",
        "src/world/creations.rs",
        "src/world/replay.rs",
        "src/world/replay",
        "src/world/device.rs",
        "src/world/camera.rs",
        "src/world/journal.rs",
        "src/world/journal",
        "src/world/delta.rs",
        "src/world/session.rs",
        "src/world/maintenance.rs",
        "src/world/metrics.rs",
        "src/world/diagnostics.rs",
        "src/world/geometry.rs",
        "src/scenes.rs",
        "../world/native/physics/src",
        "../world/native/physics/Cargo.toml",
        "../world/scenes",
        "../world/experiments",
    ] {
        println!("cargo:rerun-if-changed={source}");
        hash_tree(Path::new(source), &mut digest)?;
    }
    println!(
        "cargo:rustc-env=WORLD_DIGEST={}",
        digest
            .finalize()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>()
    );
    let mut engine = Sha256::new();
    for file in ["course", "flight", "navigation", "geometry", "sensors"] {
        let path = format!("src/world/training/{file}.rs");
        println!("cargo:rerun-if-changed={path}");
        hash_tree(Path::new(&path), &mut engine)?;
    }
    println!(
        "cargo:rustc-env=TRAINING_DIGEST={}",
        engine
            .finalize()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>()
    );
    let dir = Path::new("../control/proto");
    let mut config = tonic_prost_build::Config::new();
    config.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    tonic_prost_build::configure()
        .build_client(false)
        .compile_with_config(
            config,
            &[dir.join("agent.proto"), dir.join("stream.proto")],
            &[dir.to_path_buf()],
        )?;
    Ok(())
}
