/**
 * Where the code lives (one folder per product, 2026-12-23): each product's modules sit in `products/<product>/<module>`,
 * and what every product shares sits in `platform/<module>`. The architecture tests read the layout from here, so a
 * new module or product is added in one place.
 */

/** The top-level folders that hold modules. */
export const MODULE_ROOTS = ["products", "platform"] as const;

/** The products, each one folder that an outside expert can own and review on its own. */
export const PRODUCTS = ["prove", "launch", "run", "messaging", "voice"] as const;

/**
 * A module's name and folder for a repo path (`products/prove/research/x.ts`) or an import (`@/products/prove/research/x`),
 * with the path inside the module. Null outside a module. Tests folders inside a product aren't modules.
 */
export function moduleOf(path: string): { name: string; dir: string; product: string | null; rest: string[] } | null {
  const parts = path.replace(/^@\//, "").split("/");
  if (parts[0] === "products" && parts.length >= 3 && parts[2] !== "tests" && !/\.\w+$/.test(parts[2]))
    return { name: parts[2], dir: parts.slice(0, 3).join("/"), product: parts[1], rest: parts.slice(3) };
  if (parts[0] === "platform" && parts.length >= 2 && parts[1] !== "tests" && !/\.\w+$/.test(parts[1]))
    return { name: parts[1], dir: parts.slice(0, 2).join("/"), product: null, rest: parts.slice(2) };
  return null;
}

/** An import specifier that names a module (`@/products/...` or `@/platform/...`), for the import scanners. */
export const MODULE_IMPORT = /(?:import|export)\s+(?:type\s+)?[^"';]*?from\s+["'](@\/(?:products|platform)\/[^"']+)["']|import\(\s*["'](@\/(?:products|platform)\/[^"']+)["']\s*\)/g;

/** Tests kept next to their product (`products/<product>/tests`, `platform/tests`): not module code. */
export const isModuleTest = (f: string): boolean => /^(products\/[^/]+|platform)\/tests\//.test(f);
