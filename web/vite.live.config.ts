import { defineConfig } from "vite";
import tailwind from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => {
  const page = mode === "picker" ? "picker" : "live";
  return {
    plugins: [tailwind(), viteSingleFile()],
    build: { outDir: "dist-" + page, rolldownOptions: { input: page + ".html" } },
  };
});
