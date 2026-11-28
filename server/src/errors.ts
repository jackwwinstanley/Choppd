/*
 * Central failure handling.
 *   catchRouteErrors(app)  a failed handler (sync or async) is an HTTP error, not a dead process
 *   installCrashHandlers() anything else uncaught logs and exits 1, so the host restarts us cleanly
 * Both log an error's code and message only: never the error object, the stack,
 * the connection string or the request body.
 */
import type { ErrorRequestHandler, Express } from "express";

export function describeError(err: unknown): string {
  const e = err as any;
  const code = String(e?.code || e?.name || "Error");
  // "Every address refused" arrives as an AggregateError with an empty message.
  let message = String(e?.message || e?.errors?.[0]?.message || (typeof err === "string" ? err : ""));
  // JSON parse errors and Postgres data exceptions (SQLSTATE class 22) quote the bad input.
  if (e?.name === "SyntaxError" || /^22[0-9A-Z]{3}$/.test(code)) message = "(message withheld: it can quote request data)";
  message = message.replace(/postgres(ql)?:\/\/\S+/gi, "[connection string]").replace(/\s+/g, " ");
  return `${code} ${message.slice(0, 300)}`.trim();
}

// Express 4 ignores the promise an async handler returns: hand its rejection to next().
function guard(fn: (...args: any[]) => any) {
  const forward = (out: any, next: (e: unknown) => void) => {
    if (typeof out?.then === "function") out.then(undefined, (e: unknown) => next(e || new Error("handler rejected")));
    return out;
  };
  // Express tells error handlers apart by arity (4), so the wrapper has to keep it.
  return fn.length === 4
    ? function (this: unknown, err: any, req: any, res: any, next: any) { return forward(fn.call(this, err, req, res, next), next); }
    : function (this: unknown, req: any, res: any, next: any) { return forward(fn.call(this, req, res, next), next); };
}

function guardStack(stack: any[]) {
  for (const layer of stack) {
    if (layer.route) guardStack(layer.route.stack);              // a route's handlers
    else if (layer.handle?.stack) guardStack(layer.handle.stack); // a mounted router
    else layer.handle = guard(layer.handle);                      // middleware or handler
  }
}

const errorHandler: ErrorRequestHandler = (err: any, req, res, _next) => {
  // A 4xx is kept only when Express itself blames the client (bad JSON, body too
  // large, bad URL encoding). An upstream API's 401 must not become our 401.
  const clientFault = (err?.expose === true || err instanceof URIError) && err.status >= 400 && err.status < 500;
  const status = clientFault ? err.status : 500;
  // Client-fault messages can quote the request body, so log only their type.
  console.error(`[error] ${req.method} ${req.path} -> ${status} ${clientFault ? err.type || err.name : describeError(err)}`);
  if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
  res.status(status).json({ error: clientFault ? "bad-request" : "server-error" });
};

/** Call once, after every route is registered. Covers routers mounted on the app. */
export function catchRouteErrors(app: Express): void {
  const stack = (app as any)._router?.stack;   // Express 4 internal; Express 5 handles async errors itself
  if (!stack) throw new Error("catchRouteErrors: no Express 4 router (call it after the routes are registered)");
  guardStack(stack);
  app.use(errorHandler);
}

export function installCrashHandlers(): void {
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (err: unknown) => {
      console.error(`[fatal] ${event}: ${describeError(err)}`);
      process.exit(1);
    });
  }
}
