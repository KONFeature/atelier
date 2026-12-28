import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The server (apps/server) listens on :4000 in mock/dev. Proxying every
// server-owned path keeps the browser origin === server origin, so the
// httpOnly `sandbox_token` cookie and CORS are moot in dev.
const SERVER_TARGET = "http://localhost:4000";
// KEEP IN SYNC with the server-path regexes in infra/nginx/console.conf (the
// production proxy); a new top-level server path must be added to both.
// Only the oauth-* documents under /.well-known belong to the server.
const PROXY_PATHS = [
  "/v1",
  "/api",
  "/sessions",
  "/auth",
  "/health",
  "/mcp",
  "/oauth",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
];
// The OAuth endpoints are plain HTTP: only these paths upgrade to ws.
const WS_PATHS = new Set([
  "/v1",
  "/api",
  "/sessions",
  "/auth",
  "/health",
  "/mcp",
]);

export default defineConfig({
  plugins: [
    tanstackRouter({ autoCodeSplitting: true }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    port: 5174,
    host: "0.0.0.0",
    allowedHosts: true,
    // One click on Allow issues a grant: the console must not be frameable.
    headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
    proxy: Object.fromEntries(
      PROXY_PATHS.map((path) => [
        path,
        {
          target: SERVER_TARGET,
          // The server compares `Origin` with the host it is called on, and
          // Vite sends no X-Forwarded-Host on a WebSocket upgrade.
          changeOrigin: false,
          // The server derives its issuer from X-Forwarded-Host in local mode.
          xfwd: true,
          ws: WS_PATHS.has(path),
        },
      ]),
    ),
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    // `@atelier/server` is a type-only import (Eden `App` type). Never let a
    // stray value import pull the Bun/Node server graph into the browser
    // bundle — fail loudly instead. (`rolldownOptions`: Vite 8 bundles with
    // Rolldown; `rollupOptions` is only a deprecated alias.)
    rolldownOptions: {
      external: ["@atelier/server"],
    },
  },
});
