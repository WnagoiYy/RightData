import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
    react(),
    {
      name: 'rightdata-dev-cache',
      apply: 'serve',
      // Test servers must not replace the running desktop client's optimized chunks.
      config({ server, cacheDir }) {
        if (!cacheDir && server?.port && server.port !== 1420) {
          return { cacheDir: `node_modules/.vite-${server.port}` };
        }
      },
    },
  ],
  resolve: { dedupe: ['react', 'react-dom'] },
  // Keep the React runtime together across the shell and lazy workspaces.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{
            name: 'react',
            test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            minShareCount: 2,
            includeDependenciesRecursively: false,
          }],
        },
      },
    },
  },
  // Rust build output can contain generated HTML; it is not a frontend entry.
  optimizeDeps: { entries: ['index.html'] },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**", "**/target/**"],
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    },
  },
}));
