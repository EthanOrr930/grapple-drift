import { defineConfig } from "vite";
import { resolve } from "path";

export default defineConfig({
  root: resolve(__dirname, "client"),
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/api": "http://localhost:2567",
      "/matchmake": "http://localhost:2567"
    }
  },
  build: {
    outDir: resolve(__dirname, "dist/client"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "client/index.html"),
        projector: resolve(__dirname, "client/projector.html")
      }
    }
  }
});
