import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// In development the web app is served same-origin with both backends:
//   /api, /health  → gateway (default 127.0.0.1:8080)
//   /agent/*       → the sharer's local agent (default 127.0.0.1:7777), prefix stripped
const gateway = process.env.PERBYTE_GATEWAY_URL ?? "http://127.0.0.1:8080";
const agent = process.env.PERBYTE_AGENT_URL ?? "http://127.0.0.1:7777";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    headers: isolationHeaders,
    proxy: {
      "/api": { target: gateway, changeOrigin: true },
      "/health": { target: gateway, changeOrigin: true },
      "/agent": { target: agent, changeOrigin: true, rewrite: (p) => p.replace(/^\/agent/, "") },
    },
  },
  preview: {
    headers: isolationHeaders,
  },
});
