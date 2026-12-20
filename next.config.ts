/**
 * Next.js settings for the app. Kept small on purpose: hosting specifics live in open-next.config.ts and
 * wrangler.jsonc, security headers in proxy.ts and public/_headers.
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Every screen is behind a signed-in session, so pages render per request.
  // Server actions take up to 2 MB: an Ad test image can be 1.5 MB (checked again on the server).
  experimental: { authInterrupts: true, serverActions: { bodySizeLimit: "2mb" } },
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
};

/** The Next.js configuration above. Security headers and the CSP are set per request in proxy.ts, not here. */
export default nextConfig;
