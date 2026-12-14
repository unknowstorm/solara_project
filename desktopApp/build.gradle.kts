import org.jetbrains.compose.desktop.application.dsl.TargetFormat

plugins {
    alias(libs.plugins.kotlinJvm)
    alias(libs.plugins.composeMultiplatform)
    alias(libs.plugins.composeCompiler)
}

dependencies {
    implementation(project(":shared"))

    implementation(compose.desktop.currentOs)
    implementation(libs.kotlinx.coroutinesSwing)

    implementation(libs.compose.uiToolingPreview)
}

compose.desktop {
    application {
        mainClass = "com.unknowstorm.musicapp.MainKt"

        // Lets the window class be changed at startup so the desktop shell matches the window to the menu entry.
        // X11 exists only on Linux; on Windows the option would print a warning, so it is added there only.
        if (org.gradle.internal.os.OperatingSystem.current().isLinux) {
            jvmArgs("--add-opens=java.desktop/sun.awt.X11=ALL-UNNAMED")
        }

        nativeDistributions {
            targetFormats(TargetFormat.Dmg, TargetFormat.Msi, TargetFormat.Deb)
            // Shown as the application name; the Debian package name stays lowercase (see linux {} below)
            packageName = "Solara"
            packageVersion = "1.0.0"
            description = "Solara: one music player for Jamendo, Audius, Deezer, YouTube and Spotify"
            vendor = "unknowstorm"
            licenseFile.set(rootProject.file("LICENSE"))

            // The bundled runtime is trimmed by jlink; these modules are needed for HTTPS, JSON and Supabase.
            modules("java.sql", "java.naming", "java.net.http", "java.management", "jdk.crypto.ec", "jdk.unsupported")

            linux {
                packageName = "solara"
                debMaintainer = "artemrimskiy8000@gmail.com"
                menuGroup = "Sound & Video"
                appCategory = "AudioVideo"
                shortcut = true
                // Optional icon: put a square PNG (512x512) at desktopApp/icon.png
                val icon = file("icon.png")
                if (icon.exists()) iconFile.set(icon)
            }

            windows {
                menuGroup = "Solara"
                shortcut = true   // desktop shortcut
                menu = true       // Start menu entry
                dirChooser = true
                perUserInstall = true   // installs for the current user, no administrator rights needed
                // Fixed id: a newer MSI upgrades the installed Solara instead of installing a second copy. Never change it.
                upgradeUuid = "6f1d3a52-8c4e-4b7a-9d21-5e0b7c3a91f4"
                // The Windows icon must be .ico (multi-size): desktopApp/icon.ico
                val ico = file("icon.ico")
                if (ico.exists()) iconFile.set(ico)
            }
        }
    }
}