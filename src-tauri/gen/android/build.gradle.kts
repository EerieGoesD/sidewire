buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:8.11.0")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:1.9.25")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
        // HUAWEI IAP, for the AppGallery build only. Huawei: "add the Maven
        // repository address of Huawei as the last one".
        if (System.getenv("SIDEWIRE_STORE") == "huawei") {
            maven { url = uri("https://developer.huawei.com/repo/") }
        }
    }
}

tasks.register("clean").configure {
    delete("build")
}

