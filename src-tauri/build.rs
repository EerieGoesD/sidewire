fn main() {
    // SIDEWIRE_STORE=huawei builds the AppGallery version: HUAWEI IAP and a
    // 7-day trial instead of Google Play's purchases and 15 days
    // (src/licensing.rs). The Gradle files read the same variable.
    println!("cargo::rustc-check-cfg=cfg(huawei)");
    // amazon: the Amazon Appstore build (Fire tablets), also 7 days.
    println!("cargo::rustc-check-cfg=cfg(amazon)");
    println!("cargo:rerun-if-env-changed=SIDEWIRE_STORE");
    if std::env::var("SIDEWIRE_STORE").as_deref() == Ok("huawei") {
        println!("cargo:rustc-cfg=huawei");
    }
    if std::env::var("SIDEWIRE_STORE").as_deref() == Ok("amazon") {
        println!("cargo:rustc-cfg=amazon");
    }
    tauri_build::build()
}
