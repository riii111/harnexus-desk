import tailwind from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => ({
  plugins: [tailwind(), viteSingleFile()],
  build:
    mode === "live" || mode === "picker" || mode === "reservation"
      ? { outDir: `dist-${mode}`, rolldownOptions: { input: `${mode}.html` } }
      : {},
}));
