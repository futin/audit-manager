import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_PORT = Number(process.env.PORT) || 4323;
// localhost on the host, but the service name when this runs in the compose stack — there localhost is the Vite container, not the API's.
const API_TARGET = `http://${process.env.API_HOST || 'localhost'}:${API_PORT}`;

// Vite checks a request against the allow list by the file's real path, so a symlinked node_modules (every worktree links the main checkout's) has to be
// allowed by its target or the fonts 403. Falls back to the plain path before an install.
const NODE_MODULES = path.resolve(__dirname, 'node_modules');
let nodeModulesReal = NODE_MODULES;
try {
  nodeModulesReal = fs.realpathSync(NODE_MODULES);
} catch {
  // not installed yet
}

export default defineConfig({
  root: 'client',
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT) || 5179,
    // Never reachable off this machine except through `pnpm run tailnet`; compose sets WEB_HOST=0.0.0.0 inside the container, where the host side still
    // publishes the port on 127.0.0.1 only.
    host: process.env.WEB_HOST || '127.0.0.1',
    // Vite rejects any request whose Host header it does not recognise, and a tailnet name is not one it recognises. The suffix form covers every
    // node on the tailnet and survives a machine rename; narrower than `true`, which would accept any Host at all.
    allowedHosts: ['.ts.net'],
    // Vite's default answers every localhost origin on any port, so a page of another project's dev server could read the board. The board's page and its
    // API share one origin, so nothing needs a cross-origin answer. Writes are refused by the API itself (`originGuard`, host-guard.ts).
    cors: false,
    // No page may frame the board: a click inside a hidden frame is a same-origin write, which the API accepts. The API sends the same two (`frameGuard`,
    // host-guard.ts): change both together.
    headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
    // Never `xfwd: true`: the API reads X-Forwarded-For as "came over the tailnet" and refuses writes carrying it (`tailnetWriteGuard`, host-guard.ts),
    // so a forwarding header added here would make every local write look remote.
    proxy: { '/api': { target: API_TARGET } },
    // Without this, Vite's allow list is the workspace root (pnpm-workspace.yaml at the repo root), so `/@fs/app/…` served every file in the checkout —
    // CLAUDE.md, .claude/, backlog/, server source (#17). Relative entries resolve against `root` (client/); fs.strict stays at its default true.
    fs: {
      allow: [
        // the app itself
        '.',
        // shared/types and shared/derive, imported relatively, and the theme CSS that client's stylesheet @imports
        '../shared',
        // @fontsource/hanken-grotesk CSS and font files, and Vite's optimized-deps cache (node_modules/.vite)
        nodeModulesReal
      ]
    }
  },
  build: { outDir: 'dist', emptyOutDir: true }
});
