export interface VaultTab {
  id: string;
  url: string;               // Normalized URL (tracking params stripped)
  domain: string;            // Hostname for fast Domain view grouping
  title: string;
  faviconUrl?: string;
  ogImage?: string;
  snippet: string;           // Clean page excerpt + meta description

  // Timestamps
  lastAccessedAt: number;
  archivedAt: number;
  restoredCount: number;
  lastRestoredAt?: number;

  // Canonical 384-d semantic vector (Xenova/all-MiniLM-L6-v2)
  embedding: Float32Array;

  // Lifecycle & Context
  status: 'archived' | 'restored';
  sessionGroupId?: string;
  tags: string[];
}

export interface SearchResult {
  tab: VaultTab;
  score: number;             // Combined semantic + lexical score (0..1)
}
