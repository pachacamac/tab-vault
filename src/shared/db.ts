import Dexie, { type EntityTable } from 'dexie';
import type { VaultTab, SearchResult } from './types';

class TabVaultDB extends Dexie {
  tabs!: EntityTable<VaultTab, 'id'>;

  constructor() {
    super('TabVaultDatabase');
    this.version(1).stores({
      // Index status, archivedAt, domain, and url for fast multi-view queries
      tabs: 'id, &url, domain, status, archivedAt, lastAccessedAt, sessionGroupId',
    });
  }
}

export const db = new TabVaultDB();

/** Strip common tracking parameters so duplicate URLs merge cleanly */
export function normalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'];
    trackingParams.forEach((p) => u.searchParams.delete(p));
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/** Fast dot product (all-MiniLM-L6-v2 outputs L2-normalized vectors) */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/** Hybrid semantic + keyword search across archived tabs */
export async function searchVault(
  query: string,
  queryEmbedding: Float32Array | null,
  includeRestored = false
): Promise<SearchResult[]> {
  const allTabs = includeRestored
    ? await db.tabs.orderBy('archivedAt').reverse().toArray()
    : await db.tabs.where('status').equals('archived').reverse().sortBy('archivedAt');

  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return allTabs.map((tab) => ({ tab, score: 1 }));
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);

  const scoreTab = (tab: VaultTab): number => {
    const haystack = `${tab.title} ${tab.domain} ${tab.snippet}`.toLowerCase();
    const matchedTokens = tokens.filter((t) => haystack.includes(t)).length;
    const lexical = tokens.length > 0 ? matchedTokens / tokens.length : 0;

    if (!queryEmbedding) {
      return lexical;
    }

    const semanticScore = tab.embedding?.length
      ? Math.max(0, cosineSimilarity(queryEmbedding, tab.embedding))
      : 0;
    const lexicalBoost = lexical * 0.25;
    return Math.min(1, semanticScore + lexicalBoost);
  };

  return allTabs
    .map((tab) => ({ tab, score: scoreTab(tab) }))
    .filter((item) => item.score > 0.24)
    .sort((a, b) => b.score - a.score);
}

type VaultTabExport = Omit<VaultTab, 'embedding'>;

type VaultBackupV2 = {
  version: 2;
  exportedAt: number;
  count: number;
  tabs: VaultTabExport[];
};

type VaultTabSerialized = Omit<VaultTab, 'embedding'> & { embedding?: number[] };

function parseImportRows(text: string): VaultTabSerialized[] {
  const parsed: unknown = JSON.parse(text);

  if (Array.isArray(parsed)) {
    return parsed as VaultTabSerialized[];
  }

  if (parsed && typeof parsed === 'object' && 'tabs' in parsed) {
    const tabs = (parsed as VaultBackupV2).tabs;
    if (!Array.isArray(tabs)) throw new Error('Invalid backup format: tabs must be an array');
    return tabs;
  }

  throw new Error('Invalid backup format');
}

/** Download lean JSON backup (embeddings omitted; re-computed on import) */
export async function exportVaultJSON(): Promise<void> {
  const all = await db.tabs.toArray();
  const tabs: VaultTabExport[] = all.map((tab) => {
    const { embedding: _embedding, ...cleanTab } = tab;
    return cleanTab;
  });

  const payload: VaultBackupV2 = {
    version: 2,
    exportedAt: Date.now(),
    count: tabs.length,
    tabs,
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `tabvault-backup-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export type EmbedFn = (text: string) => Promise<Float32Array>;
export type ImportProgressFn = (current: number, total: number) => void;

/** Import backup JSON, re-compute embeddings locally, upsert into IndexedDB */
export async function importVaultJSON(
  file: File,
  embed: EmbedFn,
  onProgress?: ImportProgressFn
): Promise<void> {
  const text = await file.text();
  const rows = parseImportRows(text);

  if (rows.length === 0) return;

  const hydrated: VaultTab[] = [];
  const total = rows.length;

  for (let i = 0; i < rows.length; i++) {
    const item = rows[i];
    if (!item.url || !item.title) {
      throw new Error(`Row ${i + 1}: each tab must have url and title`);
    }

    const url = normalizeUrl(item.url);
    let domain = item.domain;
    if (!domain) {
      try {
        domain = new URL(url).hostname.replace(/^www\./, '');
      } catch {
        domain = 'unknown';
      }
    }

    const title = item.title;
    const snippet = item.snippet ?? '';
    const textToEmbed = `${title} (${domain}) — ${snippet}`.slice(0, 1500);

    let embedding: Float32Array;
    if (item.embedding?.length) {
      embedding = new Float32Array(item.embedding);
    } else {
      embedding = await embed(textToEmbed);
    }

    hydrated.push({
      id: item.id || crypto.randomUUID(),
      url,
      domain,
      title,
      faviconUrl: item.faviconUrl,
      ogImage: item.ogImage,
      snippet,
      lastAccessedAt: item.lastAccessedAt ?? Date.now(),
      archivedAt: item.archivedAt ?? Date.now(),
      restoredCount: item.restoredCount ?? 0,
      lastRestoredAt: item.lastRestoredAt,
      embedding,
      status: item.status ?? 'archived',
      sessionGroupId: item.sessionGroupId,
      tags: item.tags ?? [],
    });

    onProgress?.(i + 1, total);
  }

  await db.tabs.bulkPut(hydrated);
}