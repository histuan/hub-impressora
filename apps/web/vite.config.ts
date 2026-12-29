import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { createBrandProfilePlugin } from "./brand-profile.plugin.js";
import {
  createDevFixturesPlugin,
  isDevFixturesEnabled,
  resolveDevApiTarget,
} from "./dev-fixtures.plugin.js";
import { createPrecompressPlugin } from "./precompress.plugin.js";

const brandProfilePlugin = createBrandProfilePlugin();
const devFixturesEnabled = isDevFixturesEnabled();
const devFixturesPlugin = createDevFixturesPlugin({
  enabled: devFixturesEnabled,
});
const apiTarget = resolveDevApiTarget(process.env["LAPIN_DEV_API_TARGET"]);

export default defineConfig({
  publicDir: false,
  plugins: [
    brandProfilePlugin,
    react(),
    createPrecompressPlugin(),
    ...(devFixturesPlugin ? [devFixturesPlugin] : []),
  ],
  server: {
    ...(devFixturesEnabled ? { host: "127.0.0.1", strictPort: true } : {}),
    port: 5173,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
});
