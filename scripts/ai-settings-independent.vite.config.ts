import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
export default defineConfig({
  root: fileURLToPath(new URL("../apps/web/ai-settings-independent", import.meta.url)),
  base: "/",
  plugins: [vue()],
  build: {
    outDir: fileURLToPath(new URL("../apps/web/dist-ai-settings", import.meta.url)),
    emptyOutDir: true,
  },
});
