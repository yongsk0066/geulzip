use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf, process::Command};

const SOURCE: &str = "vendor/harfbuzz-15.2.0.tar.gz";
const EXPECTED: &str = "dd383dd81ad44c7f56c71d58a8ff4c0d0e965be8a44de05ad27a3e1a7212e452";

fn main() {
    println!("cargo:rerun-if-changed={SOURCE}");
    println!("cargo:rerun-if-changed=Cargo.lock");
    let root = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("harfbuzz-15.2.0");
    let digest = format!(
        "{:x}",
        Sha256::digest(fs::read(SOURCE).expect("missing HarfBuzz source"))
    );
    assert_eq!(
        digest, EXPECTED,
        "HarfBuzz source archive checksum mismatch"
    );
    if root.exists() {
        fs::remove_dir_all(&root).unwrap();
    }
    fs::create_dir_all(&root).unwrap();
    let ok = Command::new("tar")
        .args(["-xzf", SOURCE, "-C"])
        .arg(&root)
        .status()
        .expect("Install tar to unpack the included HarfBuzz source");
    assert!(ok.success(), "Could not extract the HarfBuzz sources");
    // Upstream's unity translation unit includes shaping and subsetting.
    // No system HarfBuzz, platform font backends, CLI helpers or downloads.
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .warnings(false)
        .define("HB_STATIC", None)
        .define("NDEBUG", None)
        .flag_if_supported("-fvisibility=hidden")
        .file(root.join("src/harfbuzz-subset.cc"))
        .compile("geulzip_harfbuzz");
    println!("cargo:rustc-env=GEULZIP_HB_SOURCE={digest}");
    println!(
        "cargo:rustc-env=GEULZIP_TARGET={}",
        env::var("TARGET").unwrap()
    );
}
