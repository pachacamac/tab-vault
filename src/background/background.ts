import { db, normalizeUrl } from '../shared/db';
import type { VaultTab } from '../shared/types';

const DEFAULT_STALE_THRESHOLD_HOURS = 72;
const CHECK_INTERVAL_MINUTES = 60;
const STALE_THRESHOLD_STORAGE_KEY = 'staleThresholdHours';

async function getStaleThresholdMs(): Promise<number> {
  const res = await chrome.storage.local.get(STALE_THRESHOLD_STORAGE_KEY);
  const hours = Number(res[STALE_THRESHOLD_STORAGE_KEY] ?? DEFAULT_STALE_THRESHOLD_HOURS);
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_STALE_THRESHOLD_HOURS;
  return safeHours * 60 * 60 * 1000;
}
const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';

// Keep track of tab activity reliably across browser restarts
const LAST_ACTIVE_STORAGE_KEY = 'tabLastActiveMap';

const EMPTY_LAST_ACTIVE_MAP: Record<string, number> = {};

async function getLastActiveMap(): Promise<Record<string, number>> {
  const res = await chrome.storage.local.get(LAST_ACTIVE_STORAGE_KEY);
  const stored = res[LAST_ACTIVE_STORAGE_KEY];
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return stored as Record<string, number>;
  }
  return EMPTY_LAST_ACTIVE_MAP;
}

async function touchTab(tabId: number) {
  const map = await getLastActiveMap();
  map[String(tabId)] = Date.now();
  await chrome.storage.local.set({ [LAST_ACTIVE_STORAGE_KEY]: map });
}

chrome.tabs.onActivated.addListener(({ tabId }) => touchTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') touchTab(tabId);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const map = await getLastActiveMap();
  delete map[String(tabId)];
  await chrome.storage.local.set({ [LAST_ACTIVE_STORAGE_KEY]: map });
});

/** Ensure our pinned TabVault dashboard exists */
async function openOrFocusVaultTab() {
  const vaultUrl = chrome.runtime.getURL('src/vault/vault.html');
  const existing = await chrome.tabs.query({ url: vaultUrl });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true, pinned: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: vaultUrl, pinned: true, active: true });
  }
}

chrome.action.onClicked.addListener(openOrFocusVaultTab);

/** Manage Offscreen Document lifecycle for local embeddings */
async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });

  if (existingContexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: 'Compute local text embeddings for archived browser tabs',
    });
  }
}

async function computeEmbedding(text: string): Promise<Float32Array> {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'EMBED_TEXT',
    text,
  });
  if (!response?.ok) {
    throw new Error(response?.error || 'Failed to compute embedding');
  }
  return new Float32Array(response.embedding);
}

/** Scrape lightweight text & metadata from a tab before closing it */
async function extractPageContext(tabId: number): Promise<{ snippet: string; ogImage?: string }> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const metaDesc =
          document.querySelector('meta[name="description"]')?.getAttribute('content') ||
          document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
          '';
        const ogImage =
          document.querySelector('meta[property="og:image"]')?.getAttribute('content') || undefined;
        const bodyText = (document.body?.innerText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 1200);
        return {
          snippet: `${metaDesc} ${bodyText}`.trim().slice(0, 1400),
          ogImage,
        };
      },
    });
    return results[0]?.result || { snippet: '' };
  } catch {
    // Restricted pages (e.g. Chrome Web Store, PDFs) fall back to title/URL
    return { snippet: '' };
  }
}

/** Archive a single tab into IndexedDB and close it */
export async function archiveTab(tab: chrome.tabs.Tab, sessionGroupId?: string) {
  console.log('[TabVault] archiveTab triggered:', { id: tab.id, url: tab.url, pinned: tab.pinned });
  if (!tab.id || !tab.url || tab.pinned || tab.audible) return;
  if (!tab.url.startsWith('http://') && !tab.url.startsWith('https://')) return;

  const cleanUrl = normalizeUrl(tab.url);
  const domain = new URL(cleanUrl).hostname.replace(/^www\./, '');
  const title = tab.title || cleanUrl;

  const { snippet, ogImage } = await extractPageContext(tab.id);
  const textToEmbed = `${title} (${domain}) — ${snippet}`.slice(0, 1500);
  const embedding = await computeEmbedding(textToEmbed);

  const now = Date.now();
  const lastActiveMap = await getLastActiveMap();
  const lastAccessedAt = lastActiveMap[String(tab.id)] || tab.lastAccessed || now;

  // Deduplicate by normalized URL so restored tabs update cleanly rather than duplicating
  const existing = await db.tabs.where('url').equals(cleanUrl).first();

  if (existing) {
    await db.tabs.update(existing.id, {
      title,
      domain,
      snippet: snippet || existing.snippet,
      ogImage: ogImage || existing.ogImage,
      faviconUrl: tab.favIconUrl || existing.faviconUrl,
      lastAccessedAt,
      archivedAt: now,
      embedding,
      status: 'archived',
      sessionGroupId: sessionGroupId || existing.sessionGroupId,
    });
  } else {
    const newEntry: VaultTab = {
      id: crypto.randomUUID(),
      url: cleanUrl,
      domain,
      title,
      faviconUrl: tab.favIconUrl,
      ogImage,
      snippet,
      lastAccessedAt,
      archivedAt: now,
      restoredCount: 0,
      embedding,
      status: 'archived',
      sessionGroupId,
      tags: [],
    };
    await db.tabs.add(newEntry);
  }

  await chrome.tabs.remove(tab.id);
}

/** Sweep all tabs older than the configured stale threshold */
async function sweepStaleTabs() {
  const thresholdMs = await getStaleThresholdMs();
  const tabs = await chrome.tabs.query({ pinned: false, audible: false });
  const lastActiveMap = await getLastActiveMap();
  const now = Date.now();
  const sessionGroupId = `sweep-${new Date().toISOString().slice(0, 13)}`;

  for (const tab of tabs) {
    if (!tab.id || tab.active) continue;
    const lastActive = lastActiveMap[String(tab.id)] || tab.lastAccessed || now;
    if (now - lastActive >= thresholdMs) {
      await archiveTab(tab, sessionGroupId);
    }
  }
}

// Setup alarms, right-click context menu, and open the pinned Vault tab
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('sweepStaleTabs', { periodInMinutes: CHECK_INTERVAL_MINUTES });

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'send-to-tabvault',
      title: 'Send Tab to TabVault',
      contexts: ['page', 'action'],
    });
  });

  openOrFocusVaultTab();
});

// Handle right-click menu action on webpages or the extension icon
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'send-to-tabvault' && tab) {
    await archiveTab(tab, `manual-${new Date().toISOString().slice(0, 10)}`);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'sweepStaleTabs') {
    sweepStaleTabs();
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'archive-current-tab') {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab) {
      await archiveTab(activeTab, `manual-${new Date().toISOString().slice(0, 10)}`);
    }
  }
});

// Handle manual "Sweep Now" and search query embeddings from the Vault UI
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'RUN_SWEEP_NOW') {
    sweepStaleTabs().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === 'EMBED_QUERY' && typeof msg.text === 'string') {
    computeEmbedding(msg.text)
      .then((vec) => sendResponse({ ok: true, embedding: Array.from(vec) }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});
