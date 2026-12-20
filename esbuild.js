const esbuild = require('esbuild');

esbuild.build({
  entryPoints: ['./src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  platform: 'node',
  external: ['vscode', 'web-tree-sitter', '@lumis-sh/wasm-kotlin'],
  sourcemap: true,
}).catch(() => process.exit(1));
