import java.io.FileInputStream
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    compileSdk = 36
    namespace = "app.rhodon.notes"
    defaultConfig {
        // the Tauri app had the same id and signing key, so phones update in place and keep their data
        applicationId = "app.rhodon.notes"
        minSdk = 26
        targetSdk = 36
        // scripts/release-android.sh passes the commit count, and the commit for the update check
        versionCode = (project.findProperty("rhodonBuild") as String? ?: "1").toInt()
        versionName = "0.2.0"
        buildConfigField("String", "COMMIT", "\"${project.findProperty("rhodonCommit") ?: ""}\"")
        // one ABI per APK, the one the Rust core was built for
        (project.findProperty("rhodonAbi") as String?)?.let { ndk { abiFilters += it } }
    }
    // the release key lives outside the repo (scripts/release-android.sh creates it);
    // losing it means installed copies can no longer update in place
    val keystoreProps = Properties().apply {
        val f = File(System.getProperty("user.home"), ".config/rhodon/android-keystore.properties")
        if (f.exists()) FileInputStream(f).use { load(it) }
    }
    signingConfigs {
        create("release") {
            if (keystoreProps.isNotEmpty()) {
                storeFile = File(keystoreProps["storeFile"] as String)
                storePassword = keystoreProps["password"] as String
                keyAlias = keystoreProps["keyAlias"] as String
                keyPassword = keystoreProps["password"] as String
            }
        }
    }
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.getByName("release")
            // UniFFI's bindings reach the Rust library through JNA, by reflection
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    // the Kotlin side of the Rust core and the web editor, both put there by scripts/release-android.sh
    sourceSets["main"].java.srcDir("build/generated/uniffi")
    sourceSets["main"].assets.srcDir("build/generated/assets")
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.06.00"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.biometric:biometric:1.1.0")
    // biometric pulls in an old Fragment that breaks registerForActivityResult
    implementation("androidx.fragment:fragment-ktx:1.5.4")
    implementation("net.java.dev.jna:jna:5.17.0@aar")
}
