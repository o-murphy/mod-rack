import tseslint from "typescript-eslint";
// Lint (tsc covers undefined names in .ts): undefined names (a missing import is a ReferenceError at run time, the bundler does not catch it) and unused variables.
export default [{
  files: ["src/**/*.ts"],
  languageOptions: { parser: tseslint.parser, sourceType: "module" },
  rules: { "no-unused-vars": "off", "@typescript-eslint/no-unused-vars": ["warn", { args: "none", caughtErrors: "none" }] },
  plugins: { "@typescript-eslint": tseslint.plugin },
},
{
  // src/core must stay DOM-free so it can run in Node / Bun / Deno too (docs/client-router-design.md): no browser-only globals
  files: ["src/core/**/*.ts"],
  rules: { "no-restricted-globals": ["error", ...["document", "window", "location", "localStorage", "sessionStorage", "navigator", "requestAnimationFrame",
    "ResizeObserver", "Image", "getComputedStyle", "alert", "confirm", "prompt", "matchMedia"].map((name) => ({ name, message: "src/core is DOM-free" }))] },
},
{
  files: ["src/**/*.js"],
  languageOptions: { ecmaVersion: 2022, sourceType: "module",
    globals: { document: "readonly", window: "readonly", location: "readonly", localStorage: "readonly", sessionStorage: "readonly", navigator: "readonly",
      fetch: "readonly", WebSocket: "readonly", URLSearchParams: "readonly", ResizeObserver: "readonly", requestAnimationFrame: "readonly", cancelAnimationFrame: "readonly",
      setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", Date: "readonly", Math: "readonly", console: "readonly",
      Image: "readonly", Notification: "readonly", confirm: "readonly", prompt: "readonly", alert: "readonly", getComputedStyle: "readonly", MouseEvent: "readonly",
      PointerEvent: "readonly", Event: "readonly", CustomEvent: "readonly", FormData: "readonly", FileReader: "readonly", Blob: "readonly", URL: "readonly",
      matchMedia: "readonly", MutationObserver: "readonly", IntersectionObserver: "readonly", performance: "readonly", innerWidth: "readonly", innerHeight: "readonly",
      HTMLElement: "readonly", Node: "readonly", Element: "readonly", AbortController: "readonly", structuredClone: "readonly", globalThis: "readonly" } },
  rules: { "no-undef": "error", "no-unused-vars": ["warn", { args: "none", caughtErrors: "none" }] },
},
{
  files: ["tests/**/*.js", "build.mjs"],
  languageOptions: { ecmaVersion: 2022, sourceType: "module", globals: { process: "readonly", console: "readonly", globalThis: "readonly", URLSearchParams: "readonly", URL: "readonly", setTimeout: "readonly", clearTimeout: "readonly", TextEncoder: "readonly", TextDecoder: "readonly", setImmediate: "readonly", structuredClone: "readonly", fetch: "readonly", Response: "readonly", Buffer: "readonly" } },
  rules: { "no-undef": "error", "no-unused-vars": ["warn", { args: "none", caughtErrors: "none" }] },
}];
