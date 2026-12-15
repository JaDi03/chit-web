import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: { assetsInlineLimit: 0 },
  // pnpm dev sends sandbox calls to the Go server running locally
  server: { proxy: { "/api": "http://127.0.0.1:8183" } },
});
