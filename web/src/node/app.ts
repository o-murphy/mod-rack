// The web server of the router service: port of web/serve.py (Tornado) to Hono. Same-origin proxy to MOD (MOD-UI's /websocket rejects an Origin that differs from the Host,
// so the page is served from here and every request goes to MOD with the browser's Host), the bundled client, the official MOD UI under /_mod/, and the router configuration.
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { request as httpRequest, STATUS_CODES, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { join, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import type { ConfigHub } from "./config-hub.ts";
import { attachWebSocketProxy } from "./ws-proxy.ts";

const HERE = new URL("../../", import.meta.url).pathname;            // web/

export interface AppOptions {
  /** MOD host:port (serve.py --mod) */
  mod: string;
  /** the built client (default web/public) */
  publicDir?: string;
  /** where modgui.html / modgui-embed.html are (default web/) */
  pagesDir?: string;
  /** the router configuration; without it /_rack/* answer 503 */
  hub?: ConfigHub | null;
  /** does a router run in this process (it links the plugins itself)? Told to clients by /_rack/info so that a browser does not run a second one. Default true. */
  router?: boolean;
  /** tornado's AsyncHTTPClient defaults: a request that does not finish in 20 s is a 599 */
  requestTimeoutMs?: number;
  postTimeoutMs?: number;
}

const html = (body: string | Buffer, status = 200, extra: Record<string, string> = {}) => new Response(body as BodyInit, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...extra } });
/** Tornado's write_error page (what serve.py answered for an HTTPError), and its default Content-Type */
const TORNADO_HTML = "text/html; charset=UTF-8";
const errorPage = (status: number): Response => new Response(`<html><title>${status}: ${STATUS_CODES[status]}</title><body>${status}: ${STATUS_CODES[status]}</body></html>`, { status, headers: { "Content-Type": TORNADO_HTML } });

interface Upstream { status: number; contentType: string | null; location: string | null; body: Buffer }

interface Fetch { method: "GET" | "POST"; headers: Record<string, string>; body?: Buffer; timeoutMs: number; maxRedirects: number }

/**
 * What tornado's AsyncHTTPClient.fetch(raise_error=False) gives: gzip is asked for and unpacked, a POST always has a Content-Type (urlencoded when the caller gave none) and a
 * Content-Length, redirects are followed up to `maxRedirects` (a 303, or a 301 / 302 of a POST, becomes a GET without a body; the Host header is dropped), and a connection
 * problem or a timeout is code 599.
 */
function fetchUpstream(url: string, f: Fetch): Promise<Upstream> {
  return new Promise((done) => {
    const fail = (): void => done({ status: 599, contentType: null, location: null, body: Buffer.alloc(0) });
    const headers: Record<string, string> = { ...f.headers, "Accept-Encoding": "gzip" };
    if (f.method === "POST") {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Content-Length"] = String(f.body?.length ?? 0);
    }
    const req = httpRequest(url, { method: f.method, headers, timeout: f.timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", fail);
      res.on("end", () => {
        let body = Buffer.concat(chunks);
        try { if (res.headers["content-encoding"] === "gzip") body = gunzipSync(body); } catch { return fail(); }
        const status = res.statusCode ?? 599, location = res.headers.location ?? null;
        if (f.maxRedirects > 0 && location !== null && [301, 302, 303, 307, 308].includes(status)) {
          const next: Fetch = { ...f, maxRedirects: f.maxRedirects - 1, headers: Object.fromEntries(Object.entries(f.headers).filter(([k]) => k.toLowerCase() !== "host")) };
          if (status === 303 || ((status === 301 || status === 302) && f.method === "POST")) {
            next.method = "GET"; next.body = undefined;
            next.headers = Object.fromEntries(Object.entries(next.headers).filter(([k]) => !["content-length", "content-type", "content-encoding", "transfer-encoding", "expect"].includes(k.toLowerCase())));
          }
          let target: string;
          try { target = new URL(location, url).toString(); } catch { return fail(); }
          return void fetchUpstream(target, next).then(done);
        }
        done({ status, contentType: res.headers["content-type"] ?? null, location, body });
      });
    });
    req.on("timeout", () => { req.destroy(); fail(); });
    req.on("error", fail);
    req.end(f.body);
  });
}

export function createApp(opts: AppOptions): Hono {
  const mod = opts.mod;
  const publicDir = resolve(opts.publicDir ?? join(HERE, "public")), pagesDir = resolve(opts.pagesDir ?? HERE);
  const getTimeout = opts.requestTimeoutMs ?? 20000, postTimeout = opts.postTimeoutMs ?? 120000;
  const app = new Hono();

  // RequestHandler.finish(): a 200 answer to a GET gets an Etag (sha1 of the body, unless the handler set one) and an If-None-Match that matches turns it into a 304.
  // Only get / post exist on the handlers, so a HEAD (or any other method) is a 405.
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "POST" && !(c.req.method === "PUT" && c.req.path === "/_rack/config")) return errorPage(405);
    await next();
    const res = c.res;
    if (c.req.method !== "GET" || res.status !== 200 || res.headers.has("Upgrade")) return;
    const body = Buffer.from(await res.clone().arrayBuffer());
    const etag = res.headers.get("Etag") ?? `"${createHash("sha1").update(body).digest("hex")}"`;
    const match = c.req.header("if-none-match");
    const strip = (t: string) => t.trim().replace(/^W\//, "");
    if (match && (match.trim() === "*" || match.split(",").some((t) => strip(t) === strip(etag)))) {
      const headers = new Headers(res.headers);
      for (const h of ["Content-Type", "Content-Length", "Content-Encoding", "Location"]) headers.delete(h);
      headers.set("Etag", etag);
      c.res = new Response(null, { status: 304, headers });
      return;
    }
    if (!res.headers.has("Etag")) { const headers = new Headers(res.headers); headers.set("Etag", etag); c.res = new Response(body, { status: 200, headers }); }
  });

  // MOD redirects `/` to `/?v=<release>` and rejects other values
  let release: string | null = null;
  async function modRelease(): Promise<string> {
    if (release === null) {
      const r = await fetchUpstream(`http://${mod}/system/info`, { method: "GET", headers: { Host: mod }, timeoutMs: getTimeout, maxRedirects: 5 });
      release = r.status === 200 ? String(JSON.parse(r.body.toString("utf8")).release ?? "") : "";
    }
    return release;
  }

  const search = (c: Context) => new URL(c.req.url).search;
  const host = (c: Context) => c.req.header("host") ?? "";

  async function proxyGet(c: Context, url: string): Promise<Response> {
    const r = await fetchUpstream(url, { method: "GET", headers: { Host: host(c) }, timeoutMs: getTimeout, maxRedirects: 0 });          // the browser's Host, so MOD sees same-origin
    return reply(r);
  }
  async function proxyPost(c: Context, url: string): Promise<Response> {
    const headers: Record<string, string> = { Host: host(c) };
    for (const h of ["Content-Type", "X-Upload-Config"]) { const v = c.req.header(h); if (v) headers[h] = v; }
    const r = await fetchUpstream(url, { method: "POST", headers, body: Buffer.from(await c.req.arrayBuffer()), timeoutMs: postTimeout, maxRedirects: 5 });
    return reply(r, false);
  }
  function reply(r: Upstream, withLocation = true): Response {
    const headers = new Headers();
    const noBody = r.status === 204 || r.status === 304 || (r.status >= 100 && r.status < 200);
    if (r.contentType) headers.set("Content-Type", r.contentType); else if (!noBody) headers.set("Content-Type", TORNADO_HTML);      // what Tornado writes when the handler set none
    if (withLocation && r.location) headers.set("Location", r.location);
    return new Response(noBody ? null : new Uint8Array(r.body), { status: r.status, headers });
  }

  // ---- the client ----
  const index = (): Response => {
    const path = join(publicDir, "index.html");
    if (!existsSync(path)) return errorPage(503);                            // serve.py: HTTPError(503, "not built: run `npm install && npm run build` in web/"): the message only goes to the log
    return html(readFileSync(path), 200, { "Cache-Control": "no-cache" });
  };
  app.get("/", index);
  app.get("/index.html", index);

  // public/app.js, app.css (+ .map): the bundled client. The URL carries a content hash (?v=), so no-cache is enough.
  const TYPES: Record<string, string> = { js: "text/javascript", css: "text/css", map: "application/octet-stream" };      // mimetypes.guess_type of Python 3.11
  app.get("/:file{app\\.(?:js|css)(?:\\.map)?}", (c) => {
    const name = c.req.param("file"), path = join(publicDir, name);
    if (!existsSync(path) || !statSync(path).isFile()) return errorPage(404);
    const ext = name.endsWith(".map") ? "map" : name.endsWith(".css") ? "css" : "js";
    const data = readFileSync(path), modified = statSync(path).mtime;
    modified.setMilliseconds(0);
    const headers: Record<string, string> = {
      "Content-Type": TYPES[ext], "Cache-Control": "no-cache",
      Etag: `"${createHash("sha512").update(data).digest("hex")}"`,                         // StaticFileHandler's version hash
      "Last-Modified": modified.toUTCString(),
    };
    if (c.req.query("v") !== undefined) headers.Expires = new Date(Date.now() + 86400 * 365.25 * 10 * 1000).toUTCString();      // cache_time of a versioned URL (Cache-Control is replaced by no-cache)
    // If-None-Match wins (the middleware below answers it); otherwise If-Modified-Since
    const since = c.req.header("if-modified-since");
    if (!c.req.header("if-none-match") && since && Date.parse(since) >= modified.getTime()) {
      for (const h of ["Content-Type"]) delete headers[h];
      return new Response(null, { status: 304, headers });
    }
    return new Response(data, { headers });
  });

  // another page of web/ (modgui.html)
  app.get("/:page{modgui(?:-embed)?\\.html}", (c) => {
    const path = join(pagesDir, c.req.param("page"));
    if (!path.startsWith(pagesDir + sep) || !existsSync(path) || !statSync(path).isFile()) return errorPage(404);
    return html(readFileSync(path));
  });

  // ---- the router configuration (new) ----
  const NO_ROUTER = () => new Response("router not running", { status: 503 });
  app.get("/_rack/config", (c) => {
    if (!opts.hub) return NO_ROUTER();
    return new Response(opts.hub.current(), { headers: { "Content-Type": "application/json" } });
  });
  app.get("/_rack/info", () => opts.hub ? new Response(JSON.stringify({ router: opts.router ?? true }), { headers: { "Content-Type": "application/json" } }) : NO_ROUTER());
  app.put("/_rack/config", async (c) => {
    if (!opts.hub) return NO_ROUTER();
    const r = opts.hub.command(await c.req.text());
    return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } });
  });

  // ---- the plain WebSocket address without an upgrade ----
  app.get("/websocket", () => new Response('Can "Upgrade" only to "WebSocket".', { status: 400, headers: { "Content-Type": TORNADO_HTML } }));

  // ---- the official MOD UI under /_mod/ (relative asset URLs resolve below this prefix) ----
  app.get("/_mod/*", async (c) => {
    const path = c.req.path.slice("/_mod/".length), q = search(c);
    if (!path && !q) return proxyGet(c, `http://${mod}/?v=${await modRelease()}`);
    return proxyGet(c, `http://${mod}/${path}${q}`);
  });
  app.post("/_mod/*", async (c) => proxyPost(c, `http://${mod}/${c.req.path.slice("/_mod/".length)}${search(c)}`));

  // ---- everything else goes to MOD ----
  app.get("*", (c) => proxyGet(c, `http://${mod}${c.req.path}${search(c)}`));
  app.post("*", (c) => proxyPost(c, `http://${mod}${c.req.path}${search(c)}`));
  app.all("*", () => errorPage(405));
  return app;
}

export interface Listening { server: Server; port: number; close(): Promise<void> }

/** serve.py's __main__: listen, and relay /websocket to MOD */
export function startServer(opts: AppOptions & { port: number; host?: string }): Promise<Listening> {
  const app = createApp(opts);
  return new Promise((done) => {
    const server = serve({ fetch: app.fetch, port: opts.port, hostname: opts.host ?? "0.0.0.0" }, (info) => {
      const stopWs = attachWebSocketProxy(server as Server, { mod: opts.mod, hub: opts.hub ?? null });
      done({ server: server as Server, port: info.port, close: () => new Promise<void>((ok) => { stopWs(); (server as Server).closeAllConnections?.(); server.close(() => ok()); }) });
    });
  });
}
