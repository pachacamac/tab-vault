# TabVault — Semantic Tab Archiver

Chrome extension that automatically archives inactive browser tabs into a **local**, **semantic** vault. Archived tabs are closed to free memory, but you can search them by meaning (not just keywords), browse by domain or timeline, explore a UMAP graph of related pages, and restore URLs when you need them again.

All embeddings and vault data stay on your machine. The first run downloads a quantized embedding model from Hugging Face (~23 MB); after that, inference runs locally via ONNX in a WASM offscreen document.

**PLEASE NOTE: First use will require downloading a 23MB model from Hugging Face. This is only done once. So at first it might seem like the "send to TabVault" button is not working. Just wait a few seconds and it will be ready.**

## Features

- **Automatic sweeps** — Background service worker archives tabs you have not focused for a configurable period (default 72 hours).
- **Manual archive** — Context menu (“Send Tab to TabVault”), toolbar action, or keyboard shortcut (`Alt+S` / `Cmd+Shift+S` on macOS).
- **Semantic search** — Hybrid keyword + embedding search powered by [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2).
- **Vault UI** — Timeline, domain grouping, and an interactive semantic map (UMAP) with clustering controls.
- **Import / export** — Back up or move your vault as JSON.

Pinned tabs, audible tabs, and non-http(s) URLs are skipped. Duplicate URLs are merged using normalized URLs (tracking query params stripped).

## Requirements

- [Node.js](https://nodejs.org/) 18+ (for building)
- Google Chrome (Manifest V3)

## Setup

```bash
npm install
npm run build
```

## Load in Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder in this repo.

Click the extension icon to open the pinned TabVault dashboard tab.

## Usage

| Action | How |
|--------|-----|
| Open vault | Extension toolbar icon |
| Archive current tab | `Alt+S` (Windows/Linux) or `Cmd+Shift+S` (macOS) |
| Archive from page | Right-click → **Send Tab to TabVault** |
| Sweep now | **Sweep now** in the vault UI |
| Search | Type in the vault search box (semantic when the model is ready) |

Stale threshold and graph settings can be adjusted from the vault UI.

## Development

```bash
npm run build   # Vite bundle → dist/, copies WASM assets for ONNX Runtime Web
```

### Project layout

```
public/manifest.json   Extension manifest (copied to dist/)
src/background/        Service worker: sweeps, archive, embeddings RPC
src/offscreen/         Offscreen document: Hugging Face Transformers.js pipeline
src/vault/             Vault dashboard UI, semantic map worker
src/shared/            Dexie (IndexedDB) schema, search, import/export
```

## Permissions (overview)

The extension requests `tabs`, `alarms`, `storage`, `scripting`, `offscreen`, and `contextMenus`, plus `<all_urls>` host access, so it can read lightweight page text when archiving and reach Hugging Face on first model download. See `public/manifest.json` for the full list.

## License

ISC (see `package.json`).