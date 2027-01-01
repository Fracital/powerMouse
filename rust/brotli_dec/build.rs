fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        // Default wasm32 stack is 1 MiB (16 pages). 64 KiB cuts initial memory
        // from 19 pages (1,216 KiB) to 4 pages (256 KiB) per instance.
        println!("cargo:rustc-link-arg-cdylib=-zstack-size=65536");
    }
}
