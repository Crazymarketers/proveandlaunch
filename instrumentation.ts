/**
 * Next.js calls onRequestError for every uncaught server error (pages, server actions, route handlers).
 * It goes to Sentry with the same reference (digest) the error screen shows the user, so support can find it.
 * Nothing from the request's headers, cookies or body is sent.
 * It is also put on the problem list (platform/ops) for the automatic fixer, cleaned, under the route pattern. That write
 * gets at most 3 seconds, so a struggling database can't hold the error response.
 */
import { captureException } from "@/shared/observability/sentry";
import { recordProblem } from "@/platform/ops";

/** Required by Next.js; nothing to set up at start, errors are handled in onRequestError below. */
export function register() {}

type ReqInfo = { path: string; method: string; headers: Record<string, string | string[] | undefined> };
type Ctx = { routerKind: string; routePath: string; routeType: string; renderSource?: string };

/** Reports an uncaught server error to Sentry and the problem list, with no request data. */
export async function onRequestError(err: unknown, request: Readonly<ReqInfo>, context: Readonly<Ctx>): Promise<void> {
  console.error(JSON.stringify({ level: "error", msg: "request failed", route: context.routePath, type: context.routeType,
    digest: (err as { digest?: string })?.digest }));
  await Promise.race([recordProblem({ source: "server", area: context.routePath, error: err }), new Promise((r) => setTimeout(r, 3000))]);
  await captureException(err, { kind: "request", method: request.method, path: request.path, routePath: context.routePath, routeType: context.routeType });
}
