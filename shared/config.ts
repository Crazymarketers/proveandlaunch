/**
 * Public base URL for links in emails and payment redirects, without a trailing slash.
 * In production APP_URL must be set: a missing value would send people links to localhost (QA review M3), so it fails
 * loudly instead. Development and tests fall back to http://localhost:3000.
 */
export function appUrl(): string {
  const u = process.env.APP_URL;
  if (!u) {
    if (process.env.NODE_ENV === "production") throw new Error("APP_URL is not set. Set it to the site's public address, like https://app.example.com");
    return "http://localhost:3000";
  }
  return u.replace(/\/+$/, "");
}
