/*
 * Static marketing site (deploy/site/) for hosts with no Caddy in front (Render).
 * Reproduces the live Caddyfile's getchoppd.app block:
 *
 *   @site path / /privacy /site-assets/* /cleaver.png /demo.mp4
 *   handle @site { rewrite / /index.html; rewrite /privacy /privacy.html; file_server }
 *
 * Caddy semantics kept on purpose (express.static / app.get would differ):
 *   - the path is decoded and cleaned before matching, and matching ignores case;
 *   - exact paths are exact: /privacy/ is NOT the policy page, it goes to the app;
 *   - a matched path never falls through: missing file = empty 404, and any
 *     method other than GET/HEAD on an existing file = 405.
 * Not host-scoped: every hostname pointed at this service gets the site.
 */
import fs from "node:fs";
import path from "node:path";
import type { RequestHandler } from "express";

const SITE_PATHS = /^(\/|\/privacy|\/cleaver\.png|\/demo\.mp4|\/site-assets\/.*)$/i;
const REWRITES: Record<string, string> = { "/": "/index.html", "/privacy": "/privacy.html" };

export function marketingSite(siteDir: string): RequestHandler {
  return (req, res, next) => {
    let clean: string;
    try { clean = path.posix.normalize(decodeURIComponent(req.path)); } catch { return next(); }
    if (!SITE_PATHS.test(clean)) return next();

    // Mounted ahead of helmet (Caddy added no security headers to these files).
    res.removeHeader("X-Powered-By");
    const file = REWRITES[clean.toLowerCase()] ?? clean;

    if (req.method !== "GET" && req.method !== "HEAD") {
      if (!fs.statSync(path.join(siteDir, file), { throwIfNoEntry: false })?.isFile()) return void res.status(404).end();
      res.setHeader("Allow", "GET, HEAD");
      return void res.status(405).end();
    }
    // cacheControl:false: Caddy sent ETag + Last-Modified and no Cache-Control.
    res.sendFile(file, { root: siteDir, cacheControl: false }, (err: any) => {
      if (err && !res.headersSent) res.status(err.status || 404).end();
    });
  };
}
