import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_PORT = Number(process.env.PORT) || 4323;
// localhost on the host, but the service name when this runs in the compose stack — there localhost is the Vite container, not the API's.
const API_TARGET = `http://${process.env.API_HOST || 'localhost'}:${API_PORT}`;

export default defineConfig({
  root: 'client',
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT) || 5179,
    // Never reachable off this machine except through `pnpm run tailnet`; compose sets WEB_HOST=0.0.0.0 inside the container, where the host side still
    // publishes the port on 127.0.0.1 only.
    host: process.env.WEB_HOST || '127.0.0.1',
    // Vite 5.4.12+ rejects any request whose Host header it does not recognise, and a tailnet name is not one it recognises. The suffix form covers every
    // node on the tailnet and survives a machine rename; narrower than `true`, which would accept any Host at all.
    allowedHosts: ['.ts.net'],
    proxy: { '/api': { target: API_TARGET } }
  },
  build: { outDir: 'dist', emptyOutDir: true }
});
