import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from 'tsdown';
import pkg from './package.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const shared = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  '@deepseek-ai/cordis',
];

const uiBridgeShimPath = resolve('./src/client/ui-bridge-shim.ts');

export default defineConfig({
  entry: { client: './src/client/index.tsx' },
  outDir: './lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: shared,
    alwaysBundle: [/^(?!react(?:-dom)?(?:\/|$)|@deepseek-ai\/cordis(?:\/|$))/],
  },
  plugins: [
    {
      name: 'dsh-ui-standalone-bridge',
      resolveId(id: string) {
        if (id === '@dsh-plugin/dsh-loader/client') {
          return uiBridgeShimPath;
        }
        if (id === 'virtual:arco-css') {
          return '\0virtual:arco-css';
        }
        return undefined;
      },
      load(id: string) {
        if (id === '\0virtual:arco-css') {
          const cssPath = require.resolve('@arco-design/web-react/dist/css/arco.min.css');
          const cssText = readFileSync(cssPath, 'utf8');
          return `export default ${JSON.stringify(cssText)};`;
        }
        return undefined;
      },
    },
  ],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
    codeSplitting: false,
  },
});
