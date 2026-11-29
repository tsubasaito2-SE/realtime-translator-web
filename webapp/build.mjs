import { build } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";
await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/app.js"],
  bundle: true,
  outfile: "dist/app.js",
  format: "esm",
  target: ["es2020"],
  minify: true,
  sourcemap: true,
});
await cp("public", "dist", { recursive: true });
await cp("index.html", "dist/index.html");
