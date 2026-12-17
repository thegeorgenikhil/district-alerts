import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/movies.ts"],
  format: ["esm"],
  clean: true,
  target: "es2022",
});
