/**
 * OpenNext settings for building the app as a Cloudflare Worker (hosting decision 2026-12-01: Cloudflare, not
 * Vercel).
 */
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Every page renders per request behind a session, so there is no incremental cache to store.
export default defineCloudflareConfig({});
