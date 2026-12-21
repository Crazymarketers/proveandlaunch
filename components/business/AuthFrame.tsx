/**
 * Design: the business auth layout (BizSignup, BizOnboard, BizSignin). Dark panel on the left, the form on the right.
 * On a business's own address (white-label) the left panel takes the business's colour, logo or app name, and the
 * small Powered by line if the platform shows it; the platform's wordmark doesn't appear.
 */
"use client";
import type { CSSProperties, ReactNode } from "react";
import { useAuthBrand } from "./AuthBrand";
import { BrandMark, PoweredBy } from "./BrandMark";

/** The sign-in and sign-up frame: brand panel on the left, the form on the right, with a skip link to the form. */
export function AuthFrame({ title, lede, skip = "Skip to the form", children }: { title: string; lede: string; skip?: string; children: ReactNode }) {
  const brand = useAuthBrand();
  return (
    <div className={"pc bx" + (brand ? " branded" : "")} style={brand ? (brand.style as CSSProperties) : undefined}>
      <a className="skip" href="#main">{skip}</a>
      <div className="auth">
        <section>
          <span className="wm"><BrandMark brand={brand} /></span>
          <div className="stack" style={{ gap: 16 }}><h1 className="display d-l">{title}</h1><p style={brand ? { opacity: 0.85, maxWidth: 360 } : { color: "#BDBDB3", maxWidth: 360 }}>{lede}</p></div>
          {brand ? <PoweredBy brand={brand} /> : <span className="tiny" style={{ color: "#A3A399" }}>Your data stays yours.</span>}
        </section>
        <main id="main">{children}</main>
      </div>
    </div>
  );
}
