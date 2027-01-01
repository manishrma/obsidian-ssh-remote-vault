import esbuild from "esbuild";
import { builtinModules } from "node:module";
import process from "node:process";

const production = process.argv[2] === "production";

// ssh2 optionally loads native add-ons inside try/catch and falls back to pure JS.
// Leave them as runtime requires (which simply fail inside Obsidian and trigger the fallback).
const nativeAddons = {
  name: "native-addons-external",
  setup(build) {
    build.onResolve({ filter: /\.node$/ }, (args) => ({ path: args.path, external: true }));
  },
};

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2020",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  minify: production,
  treeShaking: true,
  outfile: "main.js",
  external: [
    "obsidian",
    "electron",
    "cpu-features",
    // Provided by Obsidian at runtime. @codemirror/merge is NOT provided, so it gets bundled.
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
  plugins: [nativeAddons],
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
