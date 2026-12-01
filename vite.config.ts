import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { resolve } from 'path';
import { existsSync } from 'fs';

const nestedOrtPath = 'node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist/*.{wasm,mjs}';
const rootOrtPath = 'node_modules/onnxruntime-web/dist/*.{wasm,mjs}';
const transformersDistOrt = 'node_modules/@huggingface/transformers/dist/*.{wasm,mjs}';

const ortSource = existsSync('node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist')
  ? nestedOrtPath
  : existsSync('node_modules/onnxruntime-web/dist')
    ? rootOrtPath
    : transformersDistOrt;

export default defineConfig({
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: ortSource,
          dest: 'wasm',
        },
      ],
    }),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background/background.ts'),
        offscreen: resolve(__dirname, 'src/offscreen/offscreen.html'),
        vault: resolve(__dirname, 'src/vault/vault.html'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
