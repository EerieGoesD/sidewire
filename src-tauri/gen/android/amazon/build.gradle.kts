import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// The Amazon Appstore build's purchase code (Fire tablets). settings.gradle
// only includes this module when SIDEWIRE_STORE=amazon, so the Google Play and
// AppGallery builds never carry any Amazon code.
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// The app's public key, from Amazon's console: App Setup > Policies and
// Compliance > Additional information > View public key
// (app_related/amazon_fire_tablets). Never in git.
val pemFile = file("src/main/assets/AppstoreAuthenticationKey.pem")
if (!pemFile.exists()) {
    throw GradleException("Amazon build: put AppstoreAuthenticationKey.pem in ${pemFile.parentFile}")
}

android {
    namespace = "com.eeriegoesd.sidewire.amazon"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    // Latest on Maven Central (checked 2026-12-24).
    implementation("com.amazon.device:amazon-appstore-sdk:3.0.9")
    implementation(project(":tauri-android"))
}
