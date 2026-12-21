// The SMS gateway is its own Gradle build, separate from the Next.js app, because it runs as a long-lived
// TCP server (SMPP) that Cloudflare Workers cannot host.
rootProject.name = "sms-gateway"
