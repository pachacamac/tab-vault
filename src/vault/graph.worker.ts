import { UMAP } from 'umap-js';

export interface GraphTabInput {
  id: string;
  embedding: number[];
  title?: string;
  domain?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  sim: number;
}

export interface GraphCluster {
  id: string;
  label: string;
  centroid: [number, number];
  memberIds: string[];
  color: string;
  hull: [number, number][];
}

export interface GraphMapOptions {
  /** Min cosine similarity to merge tabs into one cluster (higher = stricter). */
  clusterSimilarity: number;
  /** Minimum archived tabs required before a cluster region is shown. */
  minClusterSize: number;
  /** Min similarity for drawing edges between dots (defaults below cluster threshold). */
  edgeSimilarity?: number;
}

export const DEFAULT_GRAPH_MAP_OPTIONS: GraphMapOptions = {
  clusterSimilarity: 0.58,
  minClusterSize: 2,
  edgeSimilarity: 0.52,
};

export interface GraphWorkerInput {
  tabs: GraphTabInput[];
  options?: GraphMapOptions;
  /** Skip UMAP when only cluster settings changed. */
  coords?: Record<string, { x: number; y: number }>;
}

export interface GraphWorkerResult {
  coords: Record<string, { x: number; y: number }>;
  edges: GraphEdge[];
  clusters: GraphCluster[];
}

function resolveGraphOptions(options?: GraphMapOptions): Required<GraphMapOptions> {
  const clusterSimilarity = options?.clusterSimilarity ?? DEFAULT_GRAPH_MAP_OPTIONS.clusterSimilarity;
  const minClusterSize = Math.max(2, Math.floor(options?.minClusterSize ?? DEFAULT_GRAPH_MAP_OPTIONS.minClusterSize));
  const edgeSimilarity =
    options?.edgeSimilarity ?? Math.max(0.45, clusterSimilarity - 0.06);
  return { clusterSimilarity, minClusterSize, edgeSimilarity };
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'how', 'to', 'a', 'an', 'of', 'in', 'on', 'is', 'are', 'was',
  'be', 'by', 'at', 'from', 'or', 'as', 'it', 'its', 'this', 'that', 'your', 'you', 'we',
  'our', 'all', 'can', 'do', 'not', 'no', 'www', 'com', 'http', 'https', 'github', 'org',
  'net', 'io', 'dev',
]);

function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function buildEdges(tabs: GraphTabInput[], threshold: number): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (let i = 0; i < tabs.length; i++) {
    for (let j = i + 1; j < tabs.length; j++) {
      const sim = dot(tabs[i].embedding, tabs[j].embedding);
      if (sim > threshold) {
        edges.push({ from: tabs[i].id, to: tabs[j].id, sim });
      }
    }
  }
  return edges;
}

function circularLayout(tabs: GraphTabInput[]): Record<string, { x: number; y: number }> {
  const coords: Record<string, { x: number; y: number }> = {};
  const n = tabs.length;
  const cx = 0.5;
  const cy = 0.5;
  const r = 0.35;
  tabs.forEach((tab, i) => {
    const angle = (2 * Math.PI * i) / Math.max(n, 1);
    coords[tab.id] = { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
  });
  return coords;
}

function layoutFromUmap(
  tabs: GraphTabInput[],
  embedding: number[][]
): Record<string, { x: number; y: number }> {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of embedding) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const rangeX = maxX - minX || 1;
  const rangeY = maxY - minY || 1;
  const coords: Record<string, { x: number; y: number }> = {};
  tabs.forEach((tab, i) => {
    const [x, y] = embedding[i];
    coords[tab.id] = {
      x: 0.08 + ((x - minX) / rangeX) * 0.84,
      y: 0.08 + ((y - minY) / rangeY) * 0.84,
    };
  });
  return coords;
}

class UnionFind {
  parent = new Map<string, string>();

  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let p = this.parent.get(x)!;
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }

  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

function clusterColor(clusterKey: string): string {
  let h = 0;
  for (let i = 0; i < clusterKey.length; i++) h = (h * 31 + clusterKey.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 55%, 45%)`;
}

function tokenizeForLabel(tab: GraphTabInput): string[] {
  const raw = `${tab.title ?? ''} ${tab.domain ?? ''}`.toLowerCase();
  return raw
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

function clusterLabel(tabs: GraphTabInput[]): string {
  const freq = new Map<string, number>();
  for (const tab of tabs) {
    for (const word of tokenizeForLabel(tab)) {
      freq.set(word, (freq.get(word) ?? 0) + 1);
    }
  }
  const top = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([w]) => w);
  return top.length ? top.join(' · ') : 'topic cluster';
}

function convexHull(points: [number, number][]): [number, number][] {
  if (points.length < 3) return points;
  const sorted = [...points].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: [number, number][] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: [number, number][] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function expandHull(hull: [number, number][], padding: number): [number, number][] {
  if (hull.length === 0) return hull;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of hull) {
    cx += x;
    cy += y;
  }
  cx /= hull.length;
  cy /= hull.length;
  return hull.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [x + (dx / len) * padding, y + (dy / len) * padding] as [number, number];
  });
}

function detectClusters(
  tabs: GraphTabInput[],
  coords: Record<string, { x: number; y: number }>,
  clusterEdges: GraphEdge[],
  minClusterSize: number
): GraphCluster[] {
  const uf = new UnionFind();
  for (const tab of tabs) uf.find(tab.id);
  for (const edge of clusterEdges) uf.union(edge.from, edge.to);

  const groups = new Map<string, string[]>();
  for (const tab of tabs) {
    const root = uf.find(tab.id);
    const list = groups.get(root) ?? [];
    list.push(tab.id);
    groups.set(root, list);
  }

  const tabById = new Map(tabs.map((t) => [t.id, t]));
  const clusters: GraphCluster[] = [];

  for (const [root, memberIds] of groups) {
    if (memberIds.length < minClusterSize) continue;

    const memberTabs = memberIds.map((id) => tabById.get(id)).filter(Boolean) as GraphTabInput[];
    let cx = 0;
    let cy = 0;
    const points: [number, number][] = [];
    for (const id of memberIds) {
      const p = coords[id];
      if (!p) continue;
      cx += p.x;
      cy += p.y;
      points.push([p.x, p.y]);
    }
    const n = points.length || 1;
    const hull = expandHull(convexHull(points), 0.03);

    clusters.push({
      id: root,
      label: clusterLabel(memberTabs),
      centroid: [cx / n, cy / n],
      memberIds,
      color: clusterColor(root),
      hull,
    });
  }

  return clusters;
}

function canReuseCoords(
  tabs: GraphTabInput[],
  coords?: Record<string, { x: number; y: number }>
): coords is Record<string, { x: number; y: number }> {
  if (!coords) return false;
  return tabs.every((tab) => coords[tab.id] != null);
}

self.onmessage = (event: MessageEvent<GraphWorkerInput>) => {
  const { tabs, options, coords: cachedCoords } = event.data;
  const resolved = resolveGraphOptions(options);
  const edges = buildEdges(tabs, resolved.edgeSimilarity);
  const clusterEdges = buildEdges(tabs, resolved.clusterSimilarity);

  let coords: Record<string, { x: number; y: number }>;
  if (canReuseCoords(tabs, cachedCoords)) {
    coords = cachedCoords;
  } else if (tabs.length < 4) {
    coords = circularLayout(tabs);
  } else {
    const vectors = tabs.map((t) => t.embedding);
    const umap = new UMAP({
      nComponents: 2,
      minDist: 0.25,
      nNeighbors: Math.min(15, tabs.length - 1),
    });
    const embedding = umap.fit(vectors);
    coords = layoutFromUmap(tabs, embedding);
  }

  const clusters = detectClusters(tabs, coords, clusterEdges, resolved.minClusterSize);

  const result: GraphWorkerResult = { coords, edges, clusters };
  self.postMessage(result);
};