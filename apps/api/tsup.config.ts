import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/server.ts"],
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  clean: true,
  splitting: false,
  // The shared package ships TypeScript source, so bundle it in.
  noExternal: ["@beavance/shared"],
});
