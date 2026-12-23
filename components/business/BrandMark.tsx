/**
 * The brand in a workspace shell's menu: the platform's wordmark, or a branded app's own logo and name, plus the small
 * "Powered by" line when the platform shows it. The brand is worked out on the server (platform/business/white-label.ts
 * shellBrand); this only draws it.
 */

/** A branded app as the shell draws it; null is the platform's own look. */
export type ShellBrandProps = { name: string; logo: string | null; poweredBy: string | null; style: Record<string, string> } | null;

/** The wordmark, or the business's logo (with its name for screen readers) or its app name. */
export function BrandMark({ brand }: { brand: ShellBrandProps }) {
  if (!brand) return <>PROVEANDLAUNCH<sup style={{ fontSize: 9 }}>®</sup></>;
  // The logo is a data: URL the server checked (PNG, JPEG or WebP, 100 KB at most); next/image adds nothing for it.
  // eslint-disable-next-line @next/next/no-img-element
  return brand.logo ? <img className="brand-logo" src={brand.logo} alt={brand.name} /> : <>{brand.name}</>;
}

/** The small Powered by line under a branded app's menu, when it is shown. */
export function PoweredBy({ brand }: { brand: ShellBrandProps }) {
  return brand?.poweredBy ? <span className="powered">{brand.poweredBy}</span> : null;
}
