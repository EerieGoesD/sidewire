import groovy.json.JsonSlurper

// The AppGallery build's purchase code (HUAWEI IAP). settings.gradle only
// includes this module when SIDEWIRE_STORE=huawei, so the Google Play build
// never carries any Huawei code. Parcelwise's module is the reference
// (app_related/huawei_app_gallery/app_requirements.txt, Section 4B).
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// Both files come from AppGallery Connect (app_related/huawei_app_gallery):
// agconnect-services.json from Project settings > General information, and
// the IAP public key from Earn > In-App Purchases > Settings.
val agcFile = file("src/main/assets/agconnect-services.json")
val keyFile = file("iap-public-key.txt")
if (!agcFile.exists()) {
    throw GradleException("Huawei build: put agconnect-services.json in ${agcFile.parentFile}")
}
if (!keyFile.exists() || keyFile.readText().isBlank()) {
    throw GradleException("Huawei build: put the IAP public key in $keyFile")
}
@Suppress("UNCHECKED_CAST")
val agcClient = (JsonSlurper().parse(agcFile) as Map<String, Any?>)["client"] as Map<String, Any?>
val hmsAppId = agcClient["app_id"].toString()
val hmsCpId = agcClient["cp_id"].toString()
val iapPublicKey = keyFile.readText().trim()

// HMS Core reads the app ID from these two entries (and from the json in
// assets). Written on every build rather than kept in git, so they always
// match the json that is in the folder.
val generatedManifest = file("src/main/AndroidManifest.xml")
generatedManifest.writeText(
    """
    <?xml version="1.0" encoding="utf-8"?>
    <manifest xmlns:android="http://schemas.android.com/apk/res/android"
        xmlns:tools="http://schemas.android.com/tools">
        <!-- Google Play's purchase permission, added by tauri-plugin-iap, is
             not wanted in a build for phones without Google Play. -->
        <uses-permission android:name="com.android.vending.BILLING" tools:node="remove" />
        <application>
            <meta-data android:name="com.huawei.hms.client.appid" android:value="appid=$hmsAppId" />
            <meta-data android:name="com.huawei.hms.client.cpid" android:value="cpid=$hmsCpId" />
        </application>
    </manifest>
    """.trimIndent()
)

android {
    namespace = "com.eeriegoesd.sidewire.huawei"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
        buildConfigField("String", "IAP_PUBLIC_KEY", "\"$iapPublicKey\"")
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    // Latest in Huawei's IAP "Version Change History" (checked 2026-11-25).
    implementation("com.huawei.hms:iap:6.13.0.300")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation(project(":tauri-android"))
}
