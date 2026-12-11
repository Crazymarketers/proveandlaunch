"use client";
import { createContext, useContext, type ReactNode } from "react";
import type { ShellBrandProps as ShellBrand } from "@/components/business/BrandMark";

/**
 * The brand the sign-in pages show. On a business's own address (white-label) the (auth) layout reads it from the
 * request's host on the server and passes it down here as plain data; everywhere else it is null and the platform's
 * own wordmark shows.
 */
const Ctx = createContext<ShellBrand>(null);

/**
 * Gives the sign-in pages the business's brand (name, colours, logo) when someone signs in on a branded app's
 * address.
 */
export function AuthBrandProvider({ brand, children }: { brand: ShellBrand; children: ReactNode }) {
  return <Ctx.Provider value={brand}>{children}</Ctx.Provider>;
}

/** The brand for the current sign-in page. */
export const useAuthBrand = () => useContext(Ctx);
