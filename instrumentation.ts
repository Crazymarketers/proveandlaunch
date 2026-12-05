import { captureException } from "@/shared/observability/sentry";

/**
 * Next.js calls onRequestError for every uncaught server error (pages, server actions, route handlers).
 * It goes to Sentry with the same reference (digest) the error screen shows the user, so support can find it.
 * Nothing from the request's headers, cookies or body is sent.
 */
export function register() {}

type ReqInfo = { path: string; method: string; headers: Record<string, string | string[] | undefined> };
type Ctx = { routerKind: string; routePath: string; routeType: string; renderSource?: string };

export async function onRequestError(err: unknown, request: Readonly<ReqInfo>, context: Readonly<Ctx>): Promise<void> {
  console.error(JSON.stringify({ level: "error", msg: "request failed", route: context.routePath, type: context.routeType,
    digest: (err as { digest?: string })?.digest }));
  await captureException(err, { kind: "request", method: request.method, path: request.path, routePath: context.routePath, routeType: context.routeType });
}
