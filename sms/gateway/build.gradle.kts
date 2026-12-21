// Build for the SMPP server. Every dependency is pinned to an exact version (docs/STANDARDS.md: dependencies are
// pinned and licence-checked; see docs/engine-licenses.md for the licence of each).
plugins {
    kotlin("jvm") version "2.0.21"
    application
}

group = "com.proveandlaunch"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    // SMPP 3.4 protocol (Apache-2.0). We use only its PDU codec and session handling; all business rules are ours.
    implementation("org.jsmpp:jsmpp:3.0.2")
    // Argon2id password hashing for SMPP logins (MIT-style Bouncy Castle licence).
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")
    // jSMPP logs through SLF4J; the simple binding writes to stderr, which the host collects (Twelve-Factor logs).
    implementation("org.slf4j:slf4j-simple:2.0.17")
    // PostgreSQL JDBC driver (BSD-2-Clause): the gateway calls only the messaging.gw_* functions (migration 0085).
    implementation("org.postgresql:postgresql:42.7.8")

    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.11.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher:1.11.3")
}

kotlin { jvmToolchain(21) }

application { mainClass.set("com.proveandlaunch.smsgateway.MainKt") }

tasks.test {
    useJUnitPlatform()
    testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}

// The SMS API's numbered answer codes (sms/api/codes.json, owner's decision 21 Dec 2026) go into the gateway as
// api-codes.json, so every error body carries the same number the public reference lists. Skipped when the file
// isn't in this checkout; the gateway then answers with the word only.
tasks.named<ProcessResources>("processResources") {
    from(rootProject.file("../api/codes.json")) { rename { "api-codes.json" } }
}
