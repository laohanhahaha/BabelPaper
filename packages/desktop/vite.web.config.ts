import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const repoRoot = resolve(__dirname, '../..');
const pluginUrl = pathToFileURL(resolve(__dirname, 'out/web/webDevPlugin.mjs')).href;

export default defineConfig(async () => {
  const mod = (await import(pluginUrl)) as { webDevPlugin: (root: string) => Plugin };
  return {
    root: resolve(__dirname, 'src/renderer'),
    publicDir: resolve(__dirname, 'src/renderer/public'),
    define: {
      'import.meta.env.VITE_WEB_MODE': JSON.stringify('1'),
    },
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer/src'),
        '@babelpaper/core': resolve(repoRoot, 'packages/core/src/index.ts'),
        '@babelpaper/engine/analysis': resolve(repoRoot, 'packages/engine/src/analysis/index.ts'),
        '@babelpaper/engine': resolve(repoRoot, 'packages/engine/src/index.ts'),
      },
    },
    plugins: [react(), mod.webDevPlugin(repoRoot)],
    server: {
      host: '127.0.0.1',
      port: Number(process.env.PORT ?? 5173),
      strictPort: false,
    },
  };
});
