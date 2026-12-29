import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("..", import.meta.url)) },
    dedupe: ["react", "react-dom"],
  },
  server: { host: "127.0.0.1", port: 3417, strictPort: true },
  clearScreen: false,
  worker: { format: "es" },
  optimizeDeps: {
    exclude: [
      "@betteroffice/docx",
      "@betteroffice/xlsx",
      "@betteroffice/docx-react",
      "@betteroffice/xlsx-react",
      "@betteroffice/fonts",
      "@betteroffice/fonts-latin",
    ],
  },
  build: { target: "safari17", assetsInlineLimit: 0, chunkSizeWarningLimit: 2500 },
});
