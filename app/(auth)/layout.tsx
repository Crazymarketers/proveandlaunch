/**
 * Sign-in, sign-up, invite and reset pages. On a business's own address (white-label, a live custom domain) they show
 * that business's brand; on the platform's address, or if the brand can't be read, the platform's own look stays.
 */
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { AuthBrandProvider } from "@/components/business/AuthBrand";
import { brandForHost, shellBrand } from "@/platform/business/white-label";

export default async function AuthLayout({ children }: { children: ReactNode }) {
  const host = (await headers()).get("host");
  const brand = await brandForHost(host).then((b) => (b ? shellBrand(b) : null)).catch(() => null);
  return <AuthBrandProvider brand={brand}>{children}</AuthBrandProvider>;
}
