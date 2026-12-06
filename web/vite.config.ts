import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, /api is proxied to the backend, which serves the API under /api (same as production).
export default defineConfig({
  plugins: [react()],
  // one copy in the bundle, the site's own, also for the shared backend/src files (escrow-check.ts, shielded.ts)
  resolve: { dedupe: ["viem", "poseidon-lite", "@zk-kit/lean-imt"] },
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://localhost:8787" } },
    // the escrow code check (backend/src/escrow-check.ts) is shared with the server and the SDK
    fs: { allow: [".", "../backend/src"] },
  },
});
