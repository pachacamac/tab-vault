import { db, exportVaultJSON, importVaultJSON, searchVault } from '../shared/db';
import type { SearchResult, VaultTab } from '../shared/types';
import {
  DEFAULT_GRAPH_MAP_OPTIONS,
  type GraphMapOptions,
  type GraphWorkerInput,
  type GraphWorkerResult,
} from './graph.worker';
import GraphWorker from './graph.worker?worker';

type VaultView = 'domain' | 'timeline' | 'map';

let currentView: VaultView = 'timeline';
let lastResults: SearchResult[] = [];
let lastQueryActive = false;
let mapMatchIds: Set<string> = new Set();
let graphCacheKey = '';
let graphCache: GraphWorkerResult | null = null;
let mapGraphOptions: GraphMapOptions = { ...DEFAULT_GRAPH_MAP_OPTIONS };

const MAP_GRAPH_SETTINGS_STORAGE_KEY = 'mapGraphSettings';
let graphWorker: Worker | null = null;
let hoveredTabId: string | null = null;
let mapStickyTabId: string | null = null;
let tooltipTab: VaultTab | null = null;

const GRAPH_SCALE_MIN = 0.6;
const GRAPH_SCALE_MAX = 4;
const graphViewport = { scale: 1, offsetX: 0, offsetY: 0 };
let isPanning = false;
let panPending = false;
let suppressMapClick = false;
const PAN_DRAG_THRESHOLD_PX = 5;
let panStart = { x: 0, y: 0, offsetX: 0, offsetY: 0 };

const MIN_NODE_HIT_RADIUS_PX = 24;

const faviconCache = new Map<string, HTMLImageElement | 'failed'>();

const searchInput = document.getElementById('searchInput') as HTMLInputElement;
const modelStatus = document.getElementById('modelStatus')!;
const statsBadge = document.getElementById('statsBadge')!;
const container = document.getElementById('vaultContainer')!;
const sweepBtn = document.getElementById('sweepBtn')!;
const exportBtn = document.getElementById('exportBtn')!;
const importBtn = document.getElementById('importBtn')!;
const importFile = document.getElementById('importFile') as HTMLInputElement;
const staleThresholdSelect = document.getElementById('staleThresholdSelect') as HTMLSelectElement;
const mapWrapper = document.getElementById('mapWrapper')!;
const mapCanvasStage = mapWrapper.querySelector('.map-canvas-stage') as HTMLElement;
const canvas = document.getElementById('semanticCanvas') as HTMLCanvasElement;
const resetGraphViewBtn = document.getElementById('resetGraphViewBtn')!;
const clusterStrictnessRange = document.getElementById('clusterStrictnessRange') as HTMLInputElement;
const clusterStrictnessValue = document.getElementById('clusterStrictnessValue')!;
const minClusterSizeSelect = document.getElementById('minClusterSizeSelect') as HTMLSelectElement;
const mapTooltip = document.getElementById('mapTooltip')!;
const tooltipFavicon = document.getElementById('tooltipFavicon') as HTMLImageElement;
const tooltipTitle = document.getElementById('tooltipTitle')!;
const tooltipMeta = document.getElementById('tooltipMeta')!;
const tooltipSnippet = document.getElementById('tooltipSnippet')!;
const tooltipRestore = document.getElementById('tooltipRestore')!;
const tooltipOpen = document.getElementById('tooltipOpen') as HTMLAnchorElement;
const tooltipDismiss = document.getElementById('tooltipDismiss')!;

modelStatus.textContent = 'Semantic AI Ready';

function formatArchivedDate(epochMs: number): string {
  const d = new Date(epochMs);
  const datePart = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const timePart = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const diffDays = Math.floor((today.getTime() - day.getTime()) / 86400000);

  let relative: string;
  if (diffDays === 0) relative = 'today';
  else if (diffDays === 1) relative = 'yesterday';
  else relative = `${diffDays}d ago`;

  return `${datePart}, ${timePart} (${relative})`;
}

function startOfLocalDay(epochMs: number): Date {
  const day = new Date(epochMs);
  day.setHours(0, 0, 0, 0);
  return day;
}

/** Local calendar date key for grouping (matches formatDateBucket labels). */
function localDayKey(epochMs: number): string {
  const day = startOfLocalDay(epochMs);
  const y = day.getFullYear();
  const m = String(day.getMonth() + 1).padStart(2, '0');
  const d = String(day.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateBucket(epochMs: number): string {
  const d = new Date(epochMs);
  const today = startOfLocalDay(Date.now());
  const day = startOfLocalDay(epochMs);
  const diffDays = Math.floor((today.getTime() - day.getTime()) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function domainColor(domain: string): string {
  let h = 0;
  for (let i = 0; i < domain.length; i++) h = (h * 31 + domain.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 65%, 55%)`;
}

function staleThresholdLabel(hours: number): string {
  if (hours === 6) return '6 hours';
  if (hours === 24) return '1 day';
  if (hours === 48) return '2 days';
  if (hours === 72) return '3 days';
  if (hours === 168) return '7 days';
  if (hours === 336) return '14 days';
  return `${hours} hours`;
}

async function loadStaleThresholdSetting() {
  const res = await chrome.storage.local.get('staleThresholdHours');
  const hours = Number(res.staleThresholdHours ?? 72);
  staleThresholdSelect.value = String(hours);
  sweepBtn.title = `Archive tabs older than ${staleThresholdLabel(hours)} now`;
}

staleThresholdSelect.addEventListener('change', async () => {
  const hours = Number(staleThresholdSelect.value);
  await chrome.storage.local.set({ staleThresholdHours: hours });
  sweepBtn.title = `Archive tabs older than ${staleThresholdLabel(hours)} now`;
});

void loadStaleThresholdSetting();

function similarityFromRangeInput(): number {
  return Number(clusterStrictnessRange.value) / 100;
}

function syncMapTuningUi() {
  const centi = Math.round(mapGraphOptions.clusterSimilarity * 100);
  clusterStrictnessRange.value = String(centi);
  clusterStrictnessValue.textContent = mapGraphOptions.clusterSimilarity.toFixed(2);
  minClusterSizeSelect.value = String(mapGraphOptions.minClusterSize);
}

function graphSettingsFingerprint(): string {
  return `${mapGraphOptions.clusterSimilarity}|${mapGraphOptions.minClusterSize}`;
}

function mapGraphWorkerPayload(
  tabs: VaultTab[],
  reuseCoords: boolean
): GraphWorkerInput {
  const payload: GraphWorkerInput = {
    tabs: tabs.map((t) => ({
      id: t.id,
      embedding: Array.from(t.embedding ?? []),
      title: t.title,
      domain: t.domain,
    })),
    options: mapGraphOptions,
  };
  if (reuseCoords && graphCache?.coords) {
    payload.coords = graphCache.coords;
  }
  return payload;
}

async function loadMapGraphSettings() {
  const res = await chrome.storage.local.get(MAP_GRAPH_SETTINGS_STORAGE_KEY);
  const stored = res[MAP_GRAPH_SETTINGS_STORAGE_KEY] as Partial<GraphMapOptions> | undefined;
  if (stored?.clusterSimilarity != null) {
    mapGraphOptions.clusterSimilarity = Math.min(0.68, Math.max(0.5, stored.clusterSimilarity));
  }
  if (stored?.minClusterSize != null) {
    mapGraphOptions.minClusterSize = Math.min(5, Math.max(2, Math.floor(stored.minClusterSize)));
  }
  syncMapTuningUi();
}

async function saveMapGraphSettings() {
  await chrome.storage.local.set({
    [MAP_GRAPH_SETTINGS_STORAGE_KEY]: mapGraphOptions,
  });
}

function invalidateGraphLayoutCache() {
  graphCache = null;
  graphCacheKey = '';
}

async function applyMapGraphSettingsChanged(reclusterOnly: boolean) {
  mapGraphOptions = {
    clusterSimilarity: similarityFromRangeInput(),
    minClusterSize: Number(minClusterSizeSelect.value),
  };
  clusterStrictnessValue.textContent = mapGraphOptions.clusterSimilarity.toFixed(2);
  await saveMapGraphSettings();

  if (currentView !== 'map' || mapTabs.length === 0) return;

  if (reclusterOnly && graphCache) {
    const worker = ensureGraphWorker();
    worker.postMessage(mapGraphWorkerPayload(mapTabs, true));
    return;
  }

  invalidateGraphLayoutCache();
  void renderMap();
}

void loadMapGraphSettings();

clusterStrictnessRange.addEventListener('input', () => {
  clusterStrictnessValue.textContent = similarityFromRangeInput().toFixed(2);
});
clusterStrictnessRange.addEventListener('change', () => {
  void applyMapGraphSettingsChanged(true);
});
minClusterSizeSelect.addEventListener('change', () => {
  void applyMapGraphSettingsChanged(true);
});

const mapCanvasResizeObserver = new ResizeObserver(() => {
  if (currentView !== 'map') return;
  resizeCanvas();
  if (graphCache) drawMap(graphCache);
});
mapCanvasResizeObserver.observe(mapCanvasStage);

function setViewMode(view: VaultView) {
  const isMap = view === 'map';
  if (!isMap) {
    mapStickyTabId = null;
    hoveredTabId = null;
    updateTooltip(null);
  }
  document.body.classList.toggle('map-active', isMap);
  mapWrapper.classList.toggle('hidden', !isMap);
  if (isMap) {
    requestAnimationFrame(() => {
      resizeCanvas();
      void renderMap();
    });
  }
}

async function restoreTab(tab: VaultTab) {
  await chrome.tabs.create({ url: tab.url, active: false });
  await db.tabs.update(tab.id, {
    status: 'restored',
    restoredCount: (tab.restoredCount || 0) + 1,
    lastRestoredAt: Date.now(),
  });
  if (mapStickyTabId === tab.id) mapStickyTabId = null;
  if (hoveredTabId === tab.id) hoveredTabId = null;
  await refresh();
}

async function deleteTab(id: string) {
  await db.tabs.delete(id);
  graphCache = null;
  graphCacheKey = '';
  await refresh();
}

function createTabCard(item: SearchResult, showScore: boolean): HTMLElement {
  const { tab, score } = item;
  const card = document.createElement('div');
  card.className = 'tab-card';

  const scoreLabel = showScore ? ` · ${Math.round(score * 100)}% match` : '';
  const faviconSrc = tab.faviconUrl || `https://www.google.com/s2/favicons?domain=${tab.domain}&sz=32`;
  const meta = `Archived ${formatArchivedDate(tab.archivedAt)}${scoreLabel}`;

  card.innerHTML = `
    <div class="tab-info">
      <img class="favicon" src="${faviconSrc}" alt="" />
      <div style="min-width: 0;">
        <a class="tab-title" href="${tab.url}" target="_blank" rel="noopener">${tab.title}</a>
        <div class="tab-url">${tab.url}</div>
        <div class="tab-meta">${meta}</div>
        ${tab.snippet ? `<div class="tab-snippet">${tab.snippet}</div>` : ''}
      </div>
    </div>
    <div class="tab-actions">
      <button class="restore-btn">Restore</button>
      <button class="delete-btn" title="Delete permanently">✕</button>
    </div>
  `;

  card.querySelector('.restore-btn')!.addEventListener('click', () => restoreTab(tab));
  card.querySelector('.delete-btn')!.addEventListener('click', () => deleteTab(tab.id));
  return card;
}

function renderFlatResults(results: SearchResult[], showScore: boolean, header?: string) {
  if (header) {
    const h = document.createElement('h2');
    h.className = 'semantic-matches-header';
    h.textContent = header;
    container.appendChild(h);
  }
  results.forEach((item) => container.appendChild(createTabCard(item, showScore)));
}

function renderDomainView(results: SearchResult[]) {
  const byDomain = new Map<string, SearchResult[]>();
  results.forEach((item) => {
    const list = byDomain.get(item.tab.domain) || [];
    list.push(item);
    byDomain.set(item.tab.domain, list);
  });

  Array.from(byDomain.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .forEach(([domain, items]) => {
      const section = document.createElement('section');
      section.className = 'domain-group';
      section.innerHTML = `
        <div class="domain-header">
          <strong>${domain} (${items.length})</strong>
          <button class="secondary-btn restore-all-btn">Restore All (${items.length})</button>
        </div>
      `;
      section.querySelector('.restore-all-btn')!.addEventListener('click', async () => {
        for (const it of items) await restoreTab(it.tab);
      });
      items.forEach((it) => section.appendChild(createTabCard(it, false)));
      container.appendChild(section);
    });
}

function renderTimelineView(results: SearchResult[]) {
  const byDay = new Map<string, { label: string; items: SearchResult[]; sortKey: number }>();
  results.forEach((item) => {
    const label = formatDateBucket(item.tab.archivedAt);
    const dayKey = localDayKey(item.tab.archivedAt);
    const bucket = byDay.get(dayKey) || { label, items: [], sortKey: item.tab.archivedAt };
    bucket.items.push(item);
    bucket.sortKey = Math.max(bucket.sortKey, item.tab.archivedAt);
    byDay.set(dayKey, bucket);
  });

  Array.from(byDay.values())
    .sort((a, b) => b.sortKey - a.sortKey)
    .forEach((bucket) => {
      const section = document.createElement('section');
      section.className = 'timeline-day';
      section.innerHTML = `
        <div class="timeline-day-header">
          <strong>${bucket.label}</strong>
          <button class="secondary-btn restore-session-btn">Restore Session (${bucket.items.length})</button>
        </div>
      `;
      section.querySelector('.restore-session-btn')!.addEventListener('click', async () => {
        for (const it of bucket.items) await restoreTab(it.tab);
      });
      bucket.items
        .sort((a, b) => b.tab.archivedAt - a.tab.archivedAt)
        .forEach((it) => section.appendChild(createTabCard(it, false)));
      container.appendChild(section);
    });
}

function renderResults(results: SearchResult[], isSearching: boolean) {
  lastResults = results;
  lastQueryActive = isSearching;
  container.innerHTML = '';
  statsBadge.textContent = `${results.length} archived`;

  if (results.length === 0 && currentView !== 'map') {
    container.innerHTML = `<p style="color: var(--muted); text-align: center; margin-top: 3rem;">
      No archived tabs match your view. Right-click any page and select <b>Send Tab to TabVault</b>.
    </p>`;
    return;
  }

  if (currentView === 'map') {
    void renderMap();
    return;
  }

  if (currentView === 'timeline') {
    if (isSearching) {
      renderFlatResults(results, true, 'Top Semantic Matches');
      return;
    }
    renderTimelineView(results);
    return;
  }

  if (currentView === 'domain') {
    renderDomainView(results);
  }
}

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(rect.width * dpr);
  canvas.height = Math.floor(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function resetGraphView() {
  graphViewport.scale = 1;
  graphViewport.offsetX = 0;
  graphViewport.offsetY = 0;
  if (graphCache) drawMap(graphCache);
}

function graphToScreen(normX: number, normY: number, w: number, h: number): [number, number] {
  const baseX = normX * w;
  const baseY = normY * h;
  const cx = w / 2;
  const cy = h / 2;
  const sx = (baseX - cx) * graphViewport.scale + cx + graphViewport.offsetX;
  const sy = (baseY - cy) * graphViewport.scale + cy + graphViewport.offsetY;
  return [sx, sy];
}

function getNodeDrawRadius(isHover: boolean): number {
  const base = 12 * Math.min(graphViewport.scale, 1.5);
  return isHover ? base + 2 : base;
}

function shortNodeTitle(title: string): string {
  return title.length > 26 ? `${title.slice(0, 24)}…` : title;
}

function canvasMapMetrics() {
  const rect = canvas.getBoundingClientRect();
  return {
    rect,
    w: canvas.clientWidth || rect.width,
    h: canvas.clientHeight || rect.height,
  };
}

function matchingTabIds(): Set<string> {
  if (!lastQueryActive) return new Set(lastResults.map((r) => r.tab.id));
  return mapMatchIds;
}

function neighborIds(tabId: string, graph: GraphWorkerResult): Set<string> {
  const neighbors = new Set<string>([tabId]);
  for (const edge of graph.edges) {
    if (edge.from === tabId) neighbors.add(edge.to);
    if (edge.to === tabId) neighbors.add(edge.from);
  }
  return neighbors;
}

let mapTabs: VaultTab[] = [];

function tabById(): Map<string, VaultTab> {
  const m = new Map<string, VaultTab>();
  mapTabs.forEach((tab) => m.set(tab.id, tab));
  return m;
}

function faviconUrlFor(tab: VaultTab): string {
  return tab.faviconUrl || `https://www.google.com/s2/favicons?domain=${tab.domain}&sz=64`;
}

function faviconImageReady(img: HTMLImageElement): boolean {
  return img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
}

function getFaviconImage(url: string): HTMLImageElement | null {
  const cached = faviconCache.get(url);
  if (cached === 'failed') return null;
  if (cached instanceof HTMLImageElement) {
    if (faviconImageReady(cached)) return cached;
    if (cached.complete) faviconCache.set(url, 'failed');
    return null;
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = url;
  img.onload = () => {
    faviconCache.set(url, img);
    if (graphCache && currentView === 'map') drawMap(graphCache);
  };
  img.onerror = () => faviconCache.set(url, 'failed');
  faviconCache.set(url, img);
  return null;
}

function drawInitialBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  tab: VaultTab,
  alpha: number
) {
  ctx.globalAlpha = alpha;
  const color = domainColor(tab.domain);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#0f1117';
  ctx.font = `bold ${Math.max(9, r)}px system-ui`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const letter = (tab.domain[0] || '?').toUpperCase();
  ctx.fillText(letter, x, y + 1);
  ctx.globalAlpha = 1;
}

interface LabelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface MapHitTarget {
  id: string;
  cx: number;
  cy: number;
  hitR: number;
  labelBox: LabelBox | null;
}

let lastMapHitTargets: MapHitTarget[] = [];

function overlaps(a: LabelBox, b: LabelBox): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function pointInBox(mx: number, my: number, box: LabelBox): boolean {
  return mx >= box.x && mx <= box.x + box.w && my >= box.y && my <= box.y + box.h;
}

function mapTabById(id: string): VaultTab | undefined {
  return mapTabs.find((t) => t.id === id);
}

function syncMapTooltipFromState() {
  const activeId = hoveredTabId ?? mapStickyTabId;
  if (!activeId) {
    updateTooltip(null);
    return;
  }
  const tab = mapTabById(activeId);
  updateTooltip(tab ?? null);
}

function drawMap(graph: GraphWorkerResult) {
  resizeCanvas();
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);

  const tabs = tabById();
  const matchIds = matchingTabIds();
  const dimNonMatches = lastQueryActive;
  const highlightNeighbors = hoveredTabId ? neighborIds(hoveredTabId, graph) : null;
  const showAllLabels = graphViewport.scale > 1.4 || lastQueryActive;
  const placedLabels: LabelBox[] = [];
  lastMapHitTargets = [];

  for (const cluster of graph.clusters ?? []) {
    if (cluster.hull.length < 2) continue;
    const screenHull = cluster.hull.map(([nx, ny]) => graphToScreen(nx, ny, w, h));
    ctx.beginPath();
    ctx.moveTo(screenHull[0][0], screenHull[0][1]);
    for (let i = 1; i < screenHull.length; i++) ctx.lineTo(screenHull[i][0], screenHull[i][1]);
    ctx.closePath();
    const cm = cluster.color.match(/hsl\((\d+),\s*([\d.]+)%,\s*([\d.]+)%\)/);
    ctx.fillStyle = cm
      ? `hsla(${cm[1]}, ${cm[2]}%, ${cm[3]}%, 0.12)`
      : 'rgba(99, 102, 241, 0.08)';
    ctx.fill();

    const [cx, cy] = graphToScreen(cluster.centroid[0], cluster.centroid[1], w, h);
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = cluster.label.toUpperCase();
    const tw = ctx.measureText(label).width;
    const padX = 8;
    const padY = 4;
    ctx.fillStyle = 'rgba(15, 17, 23, 0.85)';
    ctx.beginPath();
    ctx.roundRect(cx - tw / 2 - padX, cy - 8 - padY, tw + padX * 2, 16 + padY * 2, 8);
    ctx.fill();
    ctx.fillStyle = '#c7cad4';
    ctx.fillText(label, cx, cy - 8);
  }

  for (const edge of graph.edges) {
    const a = graph.coords[edge.from];
    const b = graph.coords[edge.to];
    if (!a || !b) continue;
    const [x1, y1] = graphToScreen(a.x, a.y, w, h);
    const [x2, y2] = graphToScreen(b.x, b.y, w, h);

    const neighborEdge =
      highlightNeighbors &&
      highlightNeighbors.has(edge.from) &&
      highlightNeighbors.has(edge.to);
    const matchEdge =
      !dimNonMatches || (matchIds.has(edge.from) && matchIds.has(edge.to));

    let alpha = 0.06 + edge.sim * 0.2;
    let stroke = 'rgba(99, 102, 241,';

    if (highlightNeighbors) {
      if (neighborEdge) {
        alpha = 0.45 + edge.sim * 0.4;
        stroke = 'rgba(99, 102, 241,';
      } else {
        alpha = 0.04;
      }
    } else if (!matchEdge) {
      alpha = 0.04;
    }

    ctx.strokeStyle = `${stroke}${alpha})`;
    ctx.lineWidth = neighborEdge ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  for (const [id, tab] of tabs) {
    const pos = graph.coords[id];
    if (!pos) continue;
    const [x, y] = graphToScreen(pos.x, pos.y, w, h);
    const isMatch = matchIds.has(id);
    let alpha = 1;
    if (dimNonMatches && !isMatch) alpha = 0.22;
    if (highlightNeighbors && !highlightNeighbors.has(id)) alpha = Math.min(alpha, 0.18);

    const isHover = hoveredTabId === id;
    const r = getNodeDrawRadius(isHover);

    const favUrl = faviconUrlFor(tab);
    const favImg = getFaviconImage(favUrl);
    ctx.globalAlpha = alpha;

    ctx.strokeStyle = domainColor(tab.domain);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    if (favImg && faviconImageReady(favImg)) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r - 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(favImg, x - (r - 2), y - (r - 2), (r - 2) * 2, (r - 2) * 2);
      ctx.restore();
    } else {
      drawInitialBadge(ctx, x, y, r - 1, tab, 1);
    }

    if (isMatch && lastQueryActive) {
      ctx.strokeStyle = '#e6e8ef';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, r + 3, 0, Math.PI * 2);
      ctx.stroke();
    }

    const title = shortNodeTitle(tab.title);
    const shouldLabel = showAllLabels || isHover;
    let labelBox: LabelBox | null = null;
    if (shouldLabel) {
      ctx.font = '11px system-ui, sans-serif';
      const tw = ctx.measureText(title).width;
      const box: LabelBox = { x: x + r + 4, y: y - 8, w: tw + 4, h: 16 };
      const collision = !isHover && placedLabels.some((b) => overlaps(box, b));
      if (!collision || isHover) {
        labelBox = box;
        ctx.fillStyle = `rgba(230, 232, 239, ${alpha})`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(title, x + r + 6, y);
        if (!isHover) placedLabels.push(box);
      }
    }

    const searchRing = isMatch && lastQueryActive ? 3 : 0;
    const hitR = Math.max(MIN_NODE_HIT_RADIUS_PX, r + 6 + searchRing);
    lastMapHitTargets.push({ id, cx: x, cy: y, hitR, labelBox });

    ctx.globalAlpha = 1;
  }

}

function ensureGraphWorker(): Worker {
  if (!graphWorker) {
    graphWorker = new GraphWorker();
    graphWorker.onmessage = (ev: MessageEvent<GraphWorkerResult>) => {
      graphCache = ev.data;
      graphCacheKey = `${mapTabs
        .map((t) => t.id)
        .sort()
        .join('|')}|${graphSettingsFingerprint()}`;
      drawMap(ev.data);
    };
  }
  return graphWorker;
}

async function renderMap() {
  if (currentView !== 'map') return;

  mapTabs = await db.tabs.where('status').equals('archived').reverse().sortBy('archivedAt');

  if (mapTabs.length === 0) {
    const ctx = canvas.getContext('2d');
    resizeCanvas();
    if (ctx) {
      ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      ctx.fillStyle = '#8e95a8';
      ctx.font = '14px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('No archived tabs to map', canvas.clientWidth / 2, canvas.clientHeight / 2);
    }
    return;
  }

  const cacheKey = `${mapTabs
    .map((t) => t.id)
    .sort()
    .join('|')}|${graphSettingsFingerprint()}`;

  if (graphCache && graphCacheKey === cacheKey) {
    drawMap(graphCache);
    return;
  }

  graphCacheKey = cacheKey;
  graphCache = null;

  const worker = ensureGraphWorker();
  worker.postMessage(mapGraphWorkerPayload(mapTabs, false));
}

function pickNodeAt(clientX: number, clientY: number): VaultTab | null {
  if (!graphCache || lastMapHitTargets.length === 0) return null;
  const { rect } = canvasMapMetrics();
  const mx = clientX - rect.left;
  const my = clientY - rect.top;

  for (let i = lastMapHitTargets.length - 1; i >= 0; i--) {
    const target = lastMapHitTargets[i];
    const inCircle = Math.hypot(mx - target.cx, my - target.cy) <= target.hitR;
    const inLabel = target.labelBox ? pointInBox(mx, my, target.labelBox) : false;
    if (!inCircle && !inLabel) continue;
    const tab = mapTabById(target.id);
    if (tab) return tab;
  }
  return null;
}

function dismissMapPanel() {
  mapStickyTabId = null;
  hoveredTabId = null;
  syncMapTooltipFromState();
  if (graphCache) drawMap(graphCache);
}

function updateTooltip(tab: VaultTab | null) {
  if (!tab) {
    mapTooltip.classList.add('map-side-panel--empty');
    tooltipTab = null;
    return;
  }
  tooltipTab = tab;
  tooltipTitle.textContent = tab.title;
  tooltipMeta.textContent = `${tab.domain} · Archived ${formatArchivedDate(tab.archivedAt)}`;
  tooltipSnippet.textContent = tab.snippet || '';
  tooltipSnippet.style.display = tab.snippet ? 'block' : 'none';
  tooltipFavicon.src = faviconUrlFor(tab);
  tooltipOpen.href = tab.url;
  mapTooltip.classList.remove('map-side-panel--empty');
}

canvas.addEventListener('wheel', (ev) => {
  if (currentView !== 'map') return;
  ev.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left;
  const my = ev.clientY - rect.top;
  const factor = ev.deltaY < 0 ? 1.08 : 1 / 1.08;
  const next = Math.min(GRAPH_SCALE_MAX, Math.max(GRAPH_SCALE_MIN, graphViewport.scale * factor));
  if (next === graphViewport.scale) return;

  const cx = rect.width / 2;
  const cy = rect.height / 2;
  graphViewport.offsetX = mx - ((mx - graphViewport.offsetX - cx) * next) / graphViewport.scale - cx;
  graphViewport.offsetY = my - ((my - graphViewport.offsetY - cy) * next) / graphViewport.scale - cy;
  graphViewport.scale = next;

  if (graphCache) drawMap(graphCache);
}, { passive: false });

canvas.addEventListener('mousedown', (ev) => {
  if (currentView !== 'map' || ev.button !== 0) return;
  panPending = true;
  isPanning = false;
  panStart = {
    x: ev.clientX,
    y: ev.clientY,
    offsetX: graphViewport.offsetX,
    offsetY: graphViewport.offsetY,
  };
});

window.addEventListener('mousemove', (ev) => {
  if (panPending && !isPanning) {
    const drag = Math.hypot(ev.clientX - panStart.x, ev.clientY - panStart.y);
    if (drag >= PAN_DRAG_THRESHOLD_PX) {
      isPanning = true;
      panPending = false;
      canvas.classList.add('panning');
      hoveredTabId = null;
      syncMapTooltipFromState();
    }
  }
  if (!isPanning) return;
  graphViewport.offsetX = panStart.offsetX + (ev.clientX - panStart.x);
  graphViewport.offsetY = panStart.offsetY + (ev.clientY - panStart.y);
  if (graphCache) drawMap(graphCache);
});

window.addEventListener('mouseup', () => {
  if (isPanning) suppressMapClick = true;
  panPending = false;
  if (!isPanning) return;
  isPanning = false;
  canvas.classList.remove('panning');
});

canvas.addEventListener('mousemove', (ev) => {
  if (currentView !== 'map' || !graphCache || isPanning) return;
  const tab = pickNodeAt(ev.clientX, ev.clientY);
  const nextId = tab?.id ?? null;
  if (nextId !== hoveredTabId) {
    hoveredTabId = nextId;
    syncMapTooltipFromState();
    drawMap(graphCache);
  }
});

canvas.addEventListener('mouseleave', () => {
  if (isPanning) return;
  hoveredTabId = null;
  syncMapTooltipFromState();
  if (graphCache) drawMap(graphCache);
});

canvas.addEventListener('click', (ev) => {
  if (currentView !== 'map') return;
  if (suppressMapClick) {
    suppressMapClick = false;
    return;
  }
  const tab = pickNodeAt(ev.clientX, ev.clientY);
  if (tab) {
    mapStickyTabId = tab.id;
    hoveredTabId = tab.id;
    syncMapTooltipFromState();
    if (graphCache) drawMap(graphCache);
    return;
  }
  mapStickyTabId = null;
  hoveredTabId = null;
  syncMapTooltipFromState();
  if (graphCache) drawMap(graphCache);
});

resetGraphViewBtn.addEventListener('click', resetGraphView);

tooltipRestore.addEventListener('click', () => {
  if (tooltipTab) void restoreTab(tooltipTab);
});

tooltipDismiss.addEventListener('click', dismissMapPanel);

window.addEventListener('resize', () => {
  if (currentView === 'map') {
    resizeCanvas();
    if (graphCache) drawMap(graphCache);
  }
});

async function embedViaBackground(text: string): Promise<Float32Array> {
  const res = await chrome.runtime.sendMessage({ type: 'EMBED_QUERY', text });
  if (!res?.ok || !res.embedding) {
    throw new Error(res?.error || 'Failed to compute embedding');
  }
  return new Float32Array(res.embedding);
}

async function refresh() {
  const query = searchInput.value.trim();
  let queryVec: Float32Array | null = null;

  if (query) {
    modelStatus.textContent = 'Searching...';
    try {
      queryVec = await embedViaBackground(query);
      modelStatus.textContent = 'Semantic AI Ready';
    } catch {
      modelStatus.textContent = 'Keyword Mode';
    }
  } else {
    modelStatus.textContent = 'Semantic AI Ready';
  }

  const results = await searchVault(query, queryVec, false);
  const searching = Boolean(query);
  mapMatchIds = new Set(results.map((r) => r.tab.id));

  if (currentView === 'map') {
    lastResults = results;
    lastQueryActive = searching;
    await renderMap();
    statsBadge.textContent = `${mapTabs.length} archived`;
    return;
  }

  renderResults(results, searching);
}

let debounceTimer: number;
searchInput.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(refresh, 180);
});

document.querySelectorAll('.view-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.view-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentView = (btn as HTMLElement).dataset.view as VaultView;
    setViewMode(currentView);
    refresh();
  });
});

sweepBtn.addEventListener('click', async () => {
  sweepBtn.textContent = 'Sweeping...';
  await chrome.runtime.sendMessage({ type: 'RUN_SWEEP_NOW' });
  sweepBtn.textContent = 'Sweep';
  graphCache = null;
  graphCacheKey = '';
  await refresh();
});

exportBtn.addEventListener('click', () => {
  void exportVaultJSON();
});

importBtn.addEventListener('click', () => importFile.click());

importFile.addEventListener('change', async () => {
  const file = importFile.files?.[0];
  importFile.value = '';
  if (!file) return;
  importBtn.setAttribute('disabled', 'true');
  try {
  await importVaultJSON(file, embedViaBackground, (current, total) => {
      modelStatus.textContent = `Re-embedding ${current} / ${total} tabs...`;
    });
    graphCache = null;
    graphCacheKey = '';
    modelStatus.textContent = 'Semantic AI Ready';
    await refresh();
  } catch (err) {
    modelStatus.textContent = 'Semantic AI Ready';
    alert(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    importBtn.removeAttribute('disabled');
  }
});

chrome.tabs.onRemoved.addListener(() => setTimeout(refresh, 600));

setViewMode(currentView);
refresh();