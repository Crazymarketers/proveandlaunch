/**
 * Route `/manifest.webmanifest`: the installable app (BetaSMS spec phase 4b: "make it a PWA so people can add it to
 * their phone"). Public on purpose: browsers fetch the manifest without the session cookie. It holds only the name,
 * colours and icons, so nothing about a business or person leaks. No service worker: pages are signed-in and private,
 * so we don't keep copies of them on the phone; the app opens the live site full screen.
 */
import type { MetadataRoute } from "next";

/** The web app manifest in the design colours: ink header, off-white page. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Prove and Launch",
    short_name: "Prove & Launch",
    description: "Send SMS, see reports and run your business on Prove and Launch.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#F8F7F4",
    theme_color: "#111111",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "Send SMS", url: "/sms/send" },
      { name: "SMS reports", url: "/sms/reports" },
    ],
  };
}
