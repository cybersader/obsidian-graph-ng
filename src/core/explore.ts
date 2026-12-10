import { fail, isInt, isObj } from "./declaration";
import { checked, expressionGroup, lowerGroup, print } from './expr/engine';
import { canonical, canonicalPredicate, folderPath, groupColumn as declaredGroupColumn, validateDerivedGroup, validatePredicate, type FolderPath, type GraphDeclaration, type GroupSource, type Predicate } from './declaration';
import { describeTransform } from './derive';
import { buildProjection, filterNodes, folderColumn, relationshipRule, type DictionaryColumn, type FactRow, type Projection } from './projection';
export { folderColumn } from './projection';
/** Runtime view state. Persisted in settings, never in frontmatter; every field is
 * a declared column, path segment, group key, rule name or relation type. */
export interface ExploreView {
  query: string;
  filters: Predicate[];
  /** null uses the tuning-selected declared group source. */
  group: GroupSource | null;
  hiddenGroups: string[];
  collapsedGroups: string[];
  hiddenColors: string[];
  hiddenTypes: string[];
}
export interface ViewCamera { x: number; y: number; ratio: number }
/** Reproducible bookmark: group sources are stored by definition, not list index,
 * and the camera is normalized to the deterministic layout bounds. */
export interface SavedView { name: string; view: ExploreView; camera: ViewCamera | null }
export const emptyView = (): ExploreView => ({ query: '', filters: [], group: null, hiddenGroups: [], collapsedGroups: [], hiddenColors: [], hiddenTypes: [] });
export const NO_COLOR = '(no rule)';
/** Persisted view limits, shared by validation and the panel's own input caps. */
export const VIEW_LIMITS = { query: 512, filters: 64, keys: 20000, keyLength: 4096, savedViews: 200, viewName: 120 } as const;
const strings = (v: unknown, name: string, max: number) => {
  if (!Array.isArray(v) || v.length > max || v.some(x => typeof x !== 'string' || x.length > VIEW_LIMITS.keyLength)) fail(`${name} must be at most ${max} strings of at most ${VIEW_LIMITS.keyLength} characters`);
};
const hasOnly = (keys: string[], allowed: string) => { const list = allowed.split(' '); return !keys.some(k => !list.includes(k)); };
function validateGroup(g: unknown): asserts g is GroupSource {
  if (!isObj(g)) fail('Invalid group source');
  const o = g, keys = Object.keys(o);
  if (o.from === 'expr') { if (!hasOnly(keys, 'from expr') || typeof o.expr !== 'string') fail('Invalid expression group'); checked(o.expr); } else if (o.from === 'key') { if (!hasOnly(keys, 'from key') || typeof o.key !== 'string' || !o.key.trim()) fail('Invalid key group'); }
  else if (o.from === 'folder') {
    if (!hasOnly(keys, 'from depth prefix') || !isInt(o.depth) || (o.depth as number) < 1 || (o.depth as number) > 64) fail('Invalid folder group');
    if (o.prefix !== undefined) validatePredicate({ kind: 'folder', prefix: o.prefix });
  } else if (o.from === 'derived') validateDerivedGroup(o);
  else fail('Invalid group source');
}
export function validateView(v: unknown): asserts v is ExploreView {
  if (!isObj(v)) fail('View must be an object');
  const o = v, allowed = 'query filters group hiddenGroups collapsedGroups hiddenColors hiddenTypes'.split(' ');
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`Unknown view field: ${k}`);
  if (typeof o.query !== 'string' || o.query.length > VIEW_LIMITS.query) fail(`query must be a string of at most ${VIEW_LIMITS.query} characters`);
  if (!Array.isArray(o.filters) || o.filters.length > VIEW_LIMITS.filters) fail(`filters must be at most ${VIEW_LIMITS.filters} predicates`);
  for (const f of o.filters) validatePredicate(f);
  if (o.group !== null) validateGroup(o.group);
  for (const k of allowed.slice(3)) strings(o[k], k, VIEW_LIMITS.keys);
}
export function validateSaved(v: unknown): asserts v is SavedView[] {
  if (!Array.isArray(v) || v.length > VIEW_LIMITS.savedViews) fail(`savedViews must be at most ${VIEW_LIMITS.savedViews} entries`);
  const names = new Set<string>();
  for (const s of v) {
    if (!isObj(s) || !hasOnly(Object.keys(s), 'name view camera')) fail('Invalid saved view');
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > VIEW_LIMITS.viewName || names.has(s.name)) fail(`Saved view names must be unique, nonempty and at most ${VIEW_LIMITS.viewName} characters`);
    names.add(s.name); validateView(s.view);
    const cam = s.camera;
    if (cam !== null && (!isObj(cam) || !hasOnly(Object.keys(cam), 'x y ratio') || ![cam.x, cam.y, cam.ratio].every(Number.isFinite) || (cam.ratio as number) <= 0)) fail('Invalid saved camera');
  }
}
/** Settings form: folder strings become segments; arrays are copied, never aliased. */
export function canonicalView(v: ExploreView): ExploreView {
  const copy = structuredClone(v);
  copy.filters.forEach(canonicalPredicate);
  if (copy.group?.from === 'expr') copy.group.expr = print(checked(copy.group.expr));
  if (copy.group?.from === 'folder' && typeof copy.group.prefix === 'string') copy.group.prefix = folderPath(copy.group.prefix).split('/').filter(Boolean);
  return copy;
}
const derivedLabel = (g: Extract<GroupSource, { from: 'derived' }>) => { const part = describeTransform(g.transform); return `${part[0]!.toUpperCase()}${part.slice(1)} of ${g.key === '$identity' ? 'ID' : g.key === '$path' ? 'path' : g.key} (split at “${g.transform.delimiter}”)`; };
/** Presentation only: saved views, palette matching and worker dictionaries keep the original group key. */
export const prefixedFolder = (source?: GroupSource) => source?.from === 'folder' && !!source.prefix && !!folderPath(source.prefix);
export const outsideKey = '(outside prefix)';
export const groupDisplay = (label: string, outsideFolder?: boolean) => !outsideFolder ? label : label === outsideKey ? 'Other notes' : label === 'Other notes' ? 'Folder: Other notes' : label;
export const groupLabel = (g: GroupSource) => g.from === 'expr' ? `Expression: ${g.expr}` : g.from === 'key' ? `Property: ${g.key}` : g.from === 'derived' ? derivedLabel(g) : `Folder depth ${g.depth}${g.prefix !== undefined && folderPath(g.prefix) ? ` under ${folderPath(g.prefix)}` : ''}`;
/** Display text for a dictionary value: decoded JSON scalars, explicit missing. */
export function valueLabel(raw: string): string {
  if (raw === 'undefined') return '(missing)';
  try { const v: unknown = JSON.parse(raw); return typeof v === 'string' ? v : raw; } catch { return raw; }
}
/** Resolve a runtime group source to a dictionary column. Key groups must be materialized. */
export function groupColumn(p: Projection, d: GraphDeclaration, group: GroupSource | null, level: number): DictionaryColumn & { encoded: boolean } {
  if (group === null) {
    const g = p.groups[level] ?? { values: ['All notes'], codes: new Uint32Array(p.paths.length) };
    return { values: g.values, codes: g.codes, encoded: Boolean(g.encoded) };
  }
  const declared = d.groups.findIndex(g => canonical(g) === canonical(group));
  if (declared >= 0 && p.groups[declared]) return { ...p.groups[declared]!, encoded: Boolean(p.groups[declared]!.encoded) };
  if (group.from === 'key') {
    const c = p.columns[group.key]; if (!c) fail(`Undeclared column: ${group.key}; add it to columns`);
    return { values: c.values, codes: c.codes, encoded: true };
  }
  if (group.from === 'expr' || group.from === 'derived') {
    const ast = lowerGroup(group);
    return { ...expressionGroup(p, ast), encoded: group.from === 'expr' && ast.kind === 'ref' && ast.space === 'note' };
  }
  return { ...folderColumn(p.paths, group.depth, group.prefix), encoded: false };
}
export interface Facet { key: string; values: { raw: string; label: string; count: number; visible: number }[]; distinct: number }
export interface ExploreResult {
  visible: Uint8Array;
  /** Node → dense code in groupKeys. */
  groupCodes: Uint32Array;
  groupKeys: string[];
  groupLabels: string[];
  /** This dictionary, not the requested view, contains a prefixed-folder fallback bucket. */
  outsideFolder?: boolean;
  groupTotals: Uint32Array;
  groupVisible: Uint32Array;
  types: string[];
  typeTotals: Uint32Array;
  typeVisible: Uint32Array;
  colorCounts: Uint32Array;
  matched: number;
  nodes: number;
  edges: number;
  visibleEdges: number;
  facets: Facet[];
  /** The filters applied, and per filter the notes it hid that no earlier filter hid. */
  filters: Predicate[];
  filterHidden: number[];
  /** Notes passing every filter that the search query hid. */
  queryHidden: number;
  /** Per declared edge rule: visible lines. */
  ruleVisible: number[];
  /** Edges not drawn, each counted once under its first reason: per filter (an endpoint hidden by it), then
   * an endpoint hidden by search, an endpoint in a hidden group or color, a hidden relationship type, and inside a collapsed group. */
  edgeHidden: number[];
  /** Per filter, the relationship notes it hides (or would hide, drawn as notes) that no earlier filter hides. */
  carrierHidden?: number[];
}
export interface ExploreLimits { facetValues: number }
const lowered = new WeakMap<Projection, string[]>();
const facetCache = new WeakMap<DictionaryColumn, { limit: number; total: Uint32Array; order: number[]; labels: string[] }>();
/** The text note search matches, lower-cased: the file name (no folder or .md), NUL, then the identity. */
export function searchKey(path: string, identity: string) {
  const s = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return `${s.endsWith('.md') ? s.slice(0, -3) : s}\u0000${identity.toLowerCase()}`;
}
function searchText(p: Projection) {
  let text = lowered.get(p);
  if (!text) { text = p.paths.map((path, i) => searchKey(path, p.identities[i]!)); lowered.set(p, text); }
  return text;
}
/** Match class of a `searchKey` text for a lower-cased query: 0 name prefix, 1 name substring,
 * 2 identity only, -1 no match. */
export function matchRank(text: string, query: string) {
  const at = query ? text.indexOf(query) : -1;
  return at < 0 ? -1 : at === 0 ? 0 : at < text.indexOf('\u0000') ? 1 : 2;
}
export interface SearchHit { node: number; rank: number; length: number }
/** Merge notes [from, to) into `best`, a sorted list of at most `limit` hits: match class, then
 * shorter name, then note order. Callers chunk the range to bound each step. */
export function rankMatches(text: (i: number) => string, query: string, from: number, to: number, best: SearchHit[], limit = 20, keep: (i: number) => boolean = () => true, count?: { total: number }) {
  if (!query) return best;
  for (let i = from; i < to; i++) {
    if (!keep(i)) continue;
    const t = text(i), at = t.indexOf(query);
    if (at < 0) continue;
    if (count) count.total++;
    const full = best.length === limit, tail = full ? best[limit - 1]! : undefined;
    if (full && at > 0 && tail!.rank === 0) continue;
    const nul = t.indexOf('\u0000'), rank = at === 0 ? 0 : at < nul ? 1 : 2;
    if (full && (rank > tail!.rank || rank === tail!.rank && nul >= tail!.length)) continue;
    let pos = best.length;
    while (pos > 0) { const h = best[pos - 1]!; if (h.rank > rank || h.rank === rank && h.length > nul) pos--; else break; }
    if (pos < limit) { best.splice(pos, 0, { node: i, rank, length: nul }); if (best.length > limit) best.pop(); }
  }
  return best;
}
/** Find-a-note: up to `limit` notes kept by `keep`, in rank order, over the cached search text. Yields
 * between chunks of `chunk` notes so `cooperative` can bound, cancel and interleave the work. */
export function* searchSteps(p: Projection, query: string, keep: Uint8Array, limit = 20, chunk = 4096, count?: { total: number }): Generator<void, SearchHit[]> {
  const q = query.trim().toLowerCase().replace(/\0/g, '').slice(0, VIEW_LIMITS.query), best: SearchHit[] = [];
  if (keep.length !== p.paths.length) fail('SEARCH_MASK');
  if (!q) return best;
  // The first search must yield while building the cache too, not map every identity in one step.
  const cached = lowered.get(p), text = cached ?? new Array<string>(p.paths.length);
  for (let i = 0; i < text.length; i += chunk) {
    if (i) yield;
    const end = Math.min(text.length, i + chunk);
    if (!cached) for (let j = i; j < end; j++) text[j] = searchKey(p.paths[j]!, p.identities[j]!);
    rankMatches(j => text[j]!, q, i, end, best, Math.min(limit, 50), j => !!keep[j], count);
  }
  // Cancellation must never publish a partially initialised cache.
  if (!cached) lowered.set(p, text);
  return best;
}
/** Pure, worker-side compilation of a view to typed masks and bounded summaries.
 * Filters are ANDed columnar predicates; hidden groups/colors/types only hide. */
/** AND one filter into `base`; returns how many notes it newly hid, marking them `code` in `why`. */
export function hide(base: Uint8Array, bits: Uint8Array, why?: Uint8Array, code = 0) { let hidden = 0; for (let i = 0; i < base.length; i++) if (base[i] && !bits[i]) { base[i] = 0; hidden++; if (why) why[i] = code; } return hidden; }
/** Per filter, in order, the notes it hides that no earlier filter hides. */
export const hiddenBy = (p: Projection, filters: readonly Predicate[]) => { const base = new Uint8Array(p.paths.length).fill(1); return filters.map(f => hide(base, filterNodes(p, f))); };
/** The relationship notes among `rows` as a projection of notes only (no edges), so filters can be counted on them.
 * Groups and colour rules stay declared: they materialize columns a filter may name. */
export function relationshipNotes(rows: readonly FactRow[], d: GraphDeclaration): Projection | undefined {
  const notes = rows.filter(r => relationshipRule(r, d));
  if (!notes.length) return undefined;
  const cols = [...new Set([...d.columns, ...d.groups.flatMap(g => declaredGroupColumn(g) ?? [])])];
  try { return buildProjection(notes, { ...d, columns: cols, groups: [], edges: [], hierarchy: undefined, interest: undefined }); } catch { return undefined; }
}
/** Per filter, the relationship notes it newly hides; undefined (never a thrown view) when a filter cannot be evaluated on them. */
export function carrierHiddenBy(carriers: Projection | undefined, filters: readonly Predicate[]) {
  try { return carriers && hiddenBy(carriers, filters); } catch { return undefined; }
}
export function explore(p: Projection, d: GraphDeclaration, view: ExploreView, colors: Uint32Array, level: number, limits: ExploreLimits, prepared?: { base: Uint8Array; group: DictionaryColumn; hidden: number[]; why?: Uint8Array }): ExploreResult {
  const n = p.paths.length, base = prepared?.base ?? new Uint8Array(n).fill(1), why = prepared?.why ?? new Uint8Array(n), filterHidden = prepared?.hidden ?? view.filters.map((f, i) => hide(base, filterNodes(p, f), why, i + 1));
  const query = view.query.trim().toLowerCase(); let queryHidden = 0;
  if (query) { const text = searchText(p); for (let i = 0; i < n; i++) if (base[i] && !text[i]!.includes(query)) { base[i] = 0; queryHidden++; } }
  const g = prepared?.group ?? groupColumn(p, d, view.group, level), hiddenGroup = new Uint8Array(g.values.length);
  const hidden = new Set(view.hiddenGroups); g.values.forEach((v, i) => { if (hidden.has(v)) hiddenGroup[i] = 1; });
  const hiddenColor = new Uint8Array(d.colors.length + 1), colorNames = new Set(view.hiddenColors);
  d.colors.forEach((c, i) => { if (colorNames.has(c.name)) hiddenColor[i] = 1; }); if (colorNames.has(NO_COLOR)) hiddenColor[d.colors.length] = 1;
  const visible = new Uint8Array(n), groupTotals = new Uint32Array(g.values.length), groupVisible = new Uint32Array(g.values.length), colorCounts = new Uint32Array(d.colors.length + 1);
  let matched = 0;
  for (let i = 0; i < n; i++) {
    if (!base[i]) continue;
    matched++; const code = g.codes[i]!, color = Math.min(colors[i]!, d.colors.length); groupTotals[code]!++; colorCounts[color]!++;
    if (!hiddenGroup[code] && !hiddenColor[color]) { visible[i] = 1; groupVisible[code]!++; }
  }
  const hiddenTypes = new Set(view.hiddenTypes), hiddenType = Uint8Array.from(p.types, t => hiddenTypes.has(t) ? 1 : 0);
  const typeTotals = new Uint32Array(p.types.length), typeVisible = new Uint32Array(p.types.length);
  let visibleEdges = 0; const ruleVisible = d.edges.map(() => 0), f = view.filters.length, edgeHidden = new Array<number>(f + 4).fill(0);
  const folded = new Set(view.collapsedGroups), foldedGroup = Uint8Array.from(g.values, v => folded.has(v) ? 1 : 0);
  const src = p.source, dst = p.target, ty = p.type, rule = p.rule, gCodes = g.codes;
  for (let e = 0; e < src.length; e++) {
    const t = ty[e]!, a = src[e]!, b = dst[e]!; typeTotals[t]!++;
    if (!visible[a] || !visible[b]) {
      const ra = visible[a] ? 1e9 : why[a] ? why[a]! - 1 : base[a] ? f + 1 : f;
      const rb = visible[b] ? 1e9 : why[b] ? why[b]! - 1 : base[b] ? f + 1 : f;
      edgeHidden[ra < rb ? ra : rb]!++;
    } else if (hiddenType[t]) edgeHidden[f + 2]!++;
    else if (gCodes[a] === gCodes[b] && foldedGroup[gCodes[a]!]) edgeHidden[f + 3]!++;
    else { typeVisible[t]!++; visibleEdges++; if (rule) ruleVisible[rule[e]!]!++; }
  }
  const facets: Facet[] = [];
  for (const key of Object.keys(p.columns).sort()) {
    const c = p.columns[key]!, shown = new Uint32Array(c.values.length), codes = c.codes;
    let cached = facetCache.get(c);
    if (!cached || cached.limit !== limits.facetValues) {
      const total = new Uint32Array(c.values.length);
      for (let i = 0; i < n; i++) total[codes[i]!]!++;
      const order = Array.from(c.values.keys()).sort((a, b) => total[b]! - total[a]! || a - b).slice(0, limits.facetValues);
      cached = { limit: limits.facetValues, total, order, labels: order.map(i => valueLabel(c.values[i]!)) };
      facetCache.set(c, cached);
    }
    for (let i = 0; i < n; i++) if (visible[i]) shown[codes[i]!]!++;
    facets.push({ key, distinct: c.values.length, values: cached.order.map((idx, j) => ({ raw: c.values[idx]!, label: cached.labels[j]!, count: cached.total[idx]!, visible: shown[idx]! })) });
  }
  return { visible, outsideFolder: prefixedFolder(view.group ?? d.groups[level]) && g.values.includes(outsideKey), groupCodes: g.codes, groupKeys: g.values, groupLabels: g.encoded ? g.values.map(valueLabel) : g.values, groupTotals, groupVisible,
    types: p.types, typeTotals, typeVisible, colorCounts, matched, nodes: n, edges: p.source.length, visibleEdges, facets, filters: view.filters, filterHidden, queryHidden, ruleVisible, edgeHidden };
}
/** Projection view with hidden relation types removed, for group contraction. */
export function withoutTypes<T extends Pick<Projection, 'source' | 'target' | 'type' | 'carrier' | 'types'>>(p: T, hiddenTypes: readonly string[]): T {
  if (!hiddenTypes.length) return p;
  const hidden = new Set(hiddenTypes), keep: number[] = [];
  for (let e = 0; e < p.source.length; e++) if (!hidden.has(p.types[p.type[e]!]!)) keep.push(e);
  const pick = (a: Uint32Array) => Uint32Array.from(keep, e => a[e]!);
  return { ...p, source: pick(p.source), target: pick(p.target), type: pick(p.type), carrier: pick(p.carrier) };
}
/** Predicate summary for a legend row; values stay literal text. */
export function describePredicate(p: Predicate): string {
  if (p.kind === 'expr') return p.expr;
  if (p.kind === 'folder') return `folder ${folderPath(p.prefix) || '(root)'}`;
  if (p.kind === 'exists') return `${p.key} exists`;
  if (p.kind === 'eq') return `${p.key} = ${String(p.value)}`;
  return `${p.key} ∈ ${p.values.slice(0, 3).map(String).join(', ')}${p.values.length > 3 ? ` … ${p.values.length - 3} more` : ''}`;
}
