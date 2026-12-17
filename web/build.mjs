// Bundles src/ into public/ (what the Node app serves): public/app.js, public/app.css, public/index.html
//   node build.mjs            production: minified, transpiled for older browsers (see TARGET)
//   node build.mjs --dev      readable output + source maps
//   node build.mjs --watch    --dev and rebuild on every change
import * as esbuild from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// syntax (?. ??= ||= class fields ...) and CSS are lowered for these engines; missing APIs are not polyfilled
const TARGET = ["safari12", "chrome70", "firefox78", "ios12"];
const dev = process.argv.includes("--dev") || process.argv.includes("--watch");
const watch = process.argv.includes("--watch");

mkdirSync("public", { recursive: true });

function index() {            // src/index.html + a content hash on the bundles (the phone must not keep an old copy)
  const h = (f) => createHash("sha1").update(readFileSync(`public/${f}`)).digest("hex").slice(0, 8);
  const html = readFileSync("src/index.html", "utf8")
    .replace('href="app.css"', `href="app.css?v=${h("app.css")}"`)
    .replace('src="app.js"', `src="app.js?v=${h("app.js")}"`);
  writeFileSync("public/index.html", html);
}

const opts = {
  entryPoints: { app: "src/js/main.ts" },
  outdir: "public",
  bundle: true,
  format: "iife",            // no module scope change: the code is still one script
  target: TARGET,
  minify: !dev,
  sourcemap: dev,
  logLevel: "info",
  plugins: [{ name: "index", setup: (b) => b.onEnd(() => index()) }],
};
const cssOpts = { ...opts, entryPoints: { app: "src/style.css" }, plugins: [] };

if (watch) {
  const a = await esbuild.context(opts), c = await esbuild.context(cssOpts);
  await Promise.all([a.watch(), c.watch()]);
  console.log("watching src/ ...");
} else {
  await esbuild.build(cssOpts);       // css first: index() hashes both
  await esbuild.build(opts);
}
