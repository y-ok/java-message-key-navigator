import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");
if (watch) {
  // esbuild transpiles the bundle without checking TypeScript diagnostics.
  const { default: ts } = await import("typescript");
  ts.createWatchProgram(
    ts.createWatchCompilerHost("tsconfig.json", { noEmit: true }, ts.sys),
  );
}

const options = {
  entryPoints: ["./src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  target: "node18",
  // jsonc-parser's UMD entry hides its relative require calls from esbuild.
  mainFields: ["module", "main"],
  // VS Code supplies its API. Tree-sitter resolves the WASM files at runtime.
  external: ["vscode", "web-tree-sitter", "@lumis-sh/wasm-kotlin"],
  minify: !watch,
  sourcemap: watch,
  logLevel: "info",
};

const build = watch
  ? esbuild.context(options).then((context) => context.watch())
  : esbuild.build(options);

build.catch(() => process.exit(1));
