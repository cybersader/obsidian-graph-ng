import { fail } from "./declaration";
import { expressionFilter, expressionGroup, lowerGroup, lowerPredicate } from './expr/engine';
import { canonical, folderPath, groupColumn as declaredGroupColumn, predicateColumn, type GraphDeclaration, type Predicate, type Scalar } from './declaration';
export interface FactRow {
  path: string;
  properties: Record<string, unknown>;
  links?: Record<string, string[]>;
}
export interface DictionaryColumn { values: string[]; codes: Uint32Array; encoded?: boolean }
export interface Projection {
  paths: string[];
  identities: string[];
  carrierPaths: string[];
  offsets: Uint32Array;
  targets: Uint32Array;
  source: Uint32Array;
  target: Uint32Array;
  type: Uint32Array;
  carrier: Uint32Array;
  /** Per edge: index of the declaring `edges[]` rule, for relationship details and multi-rule carrier traversal. */
  rule?: Uint32Array;
  /** Per node: 1 + its `carrier` row when the node is a reified edge declaration drawn as a
   * node (literal display), else 0. An edge belongs to that note when `carrier[e] + 1` matches. */
  carrierNodes: Uint32Array;
  types: string[];
  columns: Record<string, DictionaryColumn>;
  groups: DictionaryColumn[];
  folders: Map<string, [number, number]>;
  unresolved: number;
  quarantined: { path: string; id: string }[];
  /** Per edge rule, relationships not drawn: target note missing, an endpoint (or the relationship note) has a duplicate ID,
   * or an endpoint is a relationship note drawn as a line. */
  dropped?: Record<string, { drawn: number; missing: number; excluded: number; lines: number }>;
  /** The first 100 relationships with a missing target: rule, source path, target reference. */
  missed?: string[][];
  /** Per reified rule: kept relationship notes, each counted once under the first rule it satisfies. */
  ruleNotes?: Record<string, number>;
  /** Declared hierarchy, when bound: per node, the resolved parents in CSR form (self and
   * unresolved references dropped, duplicates collapsed). Also used by optional family pull. */
  up?: { offsets: Uint32Array; targets: Uint32Array };
  /** Per edge 1 when its reified rule declares `highlight: 'tint'`; absent when no rule does. */
  tint?: Uint8Array;
  /** Declared `interest`, when bound: per node, the rank of its finite number in [0, 1] (ties share
   * a rank); NaN when the value is missing or not a finite number. Presentation only. */
  interest?: Float32Array;
}
export const NONE = 0xffffffff;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const scalar = (v: unknown): v is Scalar => v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
const values = (v: unknown): string[] => typeof v === 'string' ? [v] : v == null ? [] : Array.isArray(v) ? v.filter(x => x !== null && scalar(x)).map(String) : scalar(v) ? [String(v)] : [];
const has = (r: FactRow, k: string) => Object.hasOwn(r.properties, k);
/** The first reified rule a row satisfies: the row is that rule's relationship note. */
export function relationshipRule(r: FactRow, d: GraphDeclaration) {
  for (let i = 0; i < d.edges.length; i++) { const e = d.edges[i]!; if (e.kind === 'reified' && has(r, e.sourceProperty) && has(r, e.targetProperty)) return e; }
}
function remapDictionary(dict: string[], codes: Uint32Array): DictionaryColumn {
  const n = dict.length;
  if (!dict.some((v, i) => i > 0 && dict[i - 1]! > v)) return { values: dict, codes };
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => compare(dict[a]!, dict[b]!));
  const next = new Array<string>(n), remap = new Uint32Array(n);
  for (let i = 0; i < n; i++) { const old = order[i]!; next[i] = dict[old]!; remap[old] = i; }
  for (let i = 0; i < codes.length; i++) codes[i] = remap[codes[i]!]!;
  return { values: next, codes };
}
function propertyColumn(nodes: readonly FactRow[], key: string): DictionaryColumn {
  const n = nodes.length, codes = new Uint32Array(n), dict: string[] = [], rawMap = new Map<unknown, number>(), canonMap = new Map<string, number>();
  const intern = (s: string) => { let c = canonMap.get(s); if (c === undefined) { c = dict.length; dict.push(s); canonMap.set(s, c); } return c; };
  for (let i = 0; i < n; i++) {
    const v = nodes[i]!.properties[key];
    if (v === null || typeof v !== 'object') {
      let c = rawMap.get(v);
      if (c === undefined) rawMap.set(v, c = intern(JSON.stringify(v) ?? 'undefined'));
      codes[i] = c;
    } else codes[i] = intern(canonical(v));
  }
  return remapDictionary(dict, codes);
}
export function buildProjection(input: readonly FactRow[], d: GraphDeclaration): Projection {
  const sorted = input.some((r, i) => i > 0 && input[i - 1]!.path > r.path) ? [...input].sort((a, b) => compare(a.path, b.path)) : input;
  const nIn = sorted.length, byId = new Map<string, number>();
  const excluded = new Uint8Array(nIn), rowIds = new Array<string>(nIn), idKeys = d.identity;
  for (let i = 0; i < nIn; i++) {
    const r = sorted[i]!;
    if (i > 0 && sorted[i - 1]!.path === r.path) fail(`Duplicate path: ${r.path}`);
    let id = r.path;
    for (let k = 0; k < idKeys.length; k++) {
      const v = r.properties[idKeys[k]!.key];
      if (v !== null && scalar(v)) { const s = String(v); if (s.length > 0) { id = s; break; } }
    }
    rowIds[i] = id;
    const prev = byId.get(id);
    if (prev === undefined) byId.set(id, i);
    else { excluded[i] = 1; if (prev >= 0) { excluded[prev] = 1; byId.set(id, -1); } }
  }
  for (let i = 0; i < nIn; i++) {
    const id = rowIds[i]!;
    if (id !== sorted[i]!.path && id >= sorted[0]!.path && id <= sorted[nIn - 1]!.path) {
      let lo = 0, hi = nIn - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1, p = sorted[mid]!.path;
        if (p < id) lo = mid + 1; else if (p > id) hi = mid - 1;
        else { if (mid !== i) { excluded[i] = 1; excluded[mid] = 1; } break; }
      }
    }
  }
  const quarantined: { path: string; id: string }[] = [], rows: FactRow[] = [], keptIds: string[] = [], gone = new Set<string>();
  for (let i = 0; i < nIn; i++) {
    const r = sorted[i]!, id = rowIds[i]!;
    if (excluded[i]) { quarantined.push({ path: r.path, id }); gone.add(id); gone.add(r.path); }
    else { rows.push(r); keptIds.push(id); }
  }
  const dropped: NonNullable<Projection['dropped']> = Object.create(null);
  const tally = (rule: string) => dropped[rule] ??= { drawn: 0, missing: 0, excluded: 0, lines: 0 }, missed: string[][] = [];
  const own = (r: FactRow, e: GraphDeclaration['edges'][number]) => e.kind === 'inline' ? values(r.properties[e.key]).length : e.kind === 'producer' ? r.links?.[e.producer]?.length ?? 0 : values(r.properties[e.sourceProperty]).length * values(r.properties[e.targetProperty]).length;
  // A quarantined source loses its relationships too; each counts once, whatever its destination.
  if (quarantined.length) for (let i = 0; i < nIn; i++) if (excluded[i]) {
    const r = sorted[i]!;
    for (let j = 0; j < d.edges.length; j++) { const e = d.edges[j]!; if (e.kind !== 'reified' || has(r, e.sourceProperty) && has(r, e.targetProperty)) { const n = own(r, e); if (n) tally(e.name).excluded += n; } }
  }
  const nRows = rows.length, ruleNotes: Record<string, number> = Object.create(null);
  const reifiedAsNodes = d.display.reifiedAsNodes, rowToNode = new Int32Array(nRows).fill(-1);
  const nodes: FactRow[] = [], paths: string[] = [], identities: string[] = [], carrierPaths = new Array<string>(nRows);
  const references = new Map<string, number>(), nodeIndex = d.edges.some(e => e.kind === 'producer') ? new Map<string, number>() : undefined, carrierNodesArr: number[] = [];
  for (let i = 0; i < nRows; i++) {
    const r = rows[i]!, e = relationshipRule(r, d); carrierPaths[i] = r.path;
    if (e) ruleNotes[e.name] = (ruleNotes[e.name] ?? 0) + 1;
    if (reifiedAsNodes || !e) {
      const ni = nodes.length, id = keptIds[i]!;
      rowToNode[i] = ni; nodes.push(r); paths.push(r.path);
      if (references.has(id)) fail(`Ambiguous declared identity: ${id}`);
      references.set(id, ni); identities.push(id);
      if (nodeIndex) nodeIndex.set(r.path, ni);
      carrierNodesArr.push(e ? i + 1 : 0);
    }
  }
  let carriers: Set<string> | undefined;
  const miss = (rule: string, from: string, ...refs: string[]) => {
    if (!carriers) { carriers = new Set(); for (let i = 0; i < nRows; i++) if (rowToNode[i]! < 0 || carrierNodesArr[rowToNode[i]!]!) { carriers.add(rows[i]!.path); if (!reifiedAsNodes) carriers.add(keptIds[i]!); } }
    const t = tally(rule); if (refs.some(r => gone.has(r))) t.excluded++; else if (refs.some(r => carriers!.has(r))) t.lines++; else { t.missing++; if (missed.length < 100) missed.push([rule, from, refs.join(', ')]); }
  };
  // Path fallback is always available, but it must never silently shadow a declared identity.
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    if (path === identities[i]) continue;
    const existing = references.get(path);
    if (existing !== undefined && existing !== i) fail(`Identity conflicts with path: ${path}`);
    references.set(path, i);
  }
  const src: number[] = [], dst: number[] = [], rawType: number[] = [], carrier: number[] = [], tint: number[] = [], rule: number[] = [];
  const typeDict: string[] = [], typeMap = new Map<string, number>();
  const internType = (t: string) => { let id = typeMap.get(t); if (id === undefined) { id = typeDict.length; typeDict.push(t); typeMap.set(t, id); } return id; };
  let ri = 0, unresolved = 0, anyTint = false;
  const pushEdge = (a: number, b: number, ti: number, c: number, h: number) => {
    src.push(a); dst.push(b); rawType.push(ti); carrier.push(c); tint.push(h); rule.push(ri); if (h) anyTint = true;
  };
  for (let rIdx = 0; rIdx < nRows; rIdx++) {
    const r = rows[rIdx]!, selfNode = rowToNode[rIdx]!;
    for (let i = 0; i < d.edges.length; i++) {
      const e = d.edges[i]!; ri = i;
      if (e.kind === 'reified') {
        if (!has(r, e.sourceProperty) || !has(r, e.targetProperty)) continue;
        const tv = e.typeProperty ? r.properties[e.typeProperty] : undefined;
        const ti = internType(typeof tv === 'string' ? tv : (tv !== undefined ? values(tv)[0] : undefined) ?? e.type ?? e.name), h = +!!e.highlight;
        const emit = (a: string, b: string) => {
          const s = references.get(a), tn = references.get(b);
          if (s === undefined || tn === undefined) { unresolved++; miss(e.name, r.path, ...(s === undefined ? [a] : []), ...(tn === undefined ? [b] : [])); return; }
          tally(e.name).drawn++;
          if (reifiedAsNodes) { if (selfNode < 0) unresolved += 2; else { pushEdge(s, selfNode, ti, rIdx, h); pushEdge(selfNode, tn, ti, rIdx, h); } }
          else pushEdge(s, tn, ti, rIdx, h);
        };
        const sv = r.properties[e.sourceProperty], tv2 = r.properties[e.targetProperty];
        if (typeof sv === 'string' && typeof tv2 === 'string') emit(sv, tv2);
        else for (const a of values(sv)) for (const b of values(tv2)) emit(a, b);
      } else if (selfNode < 0) {
        const nOwn = own(r, e); if (nOwn) tally(e.name).lines += nOwn;
      } else {
        const map = e.kind === 'inline' ? references : nodeIndex!, ti = internType(e.type);
        const emit = (ref: string) => { const t = map.get(ref); if (t === undefined) { unresolved++; miss(e.name, r.path, ref); } else { tally(e.name).drawn++; pushEdge(selfNode, t, ti, NONE, 0); } };
        if (e.kind === 'inline') {
          const iv = r.properties[e.key];
          if (typeof iv === 'string') emit(iv); else if (iv != null) for (const ref of values(iv)) emit(ref);
        } else {
          const links = r.links?.[e.producer];
          if (!links?.length) continue;
          const ordered = links.length > 1 && links.some((x, k) => k > 0 && links[k - 1]! > x) ? [...links].sort(compare) : links;
          for (const ref of ordered) emit(ref);
        }
      }
    }
  }
  const nNodes = nodes.length, nEdges = src.length;
  const offsets = new Uint32Array(nNodes + 1);
  for (let i = 0; i < nEdges; i++) { offsets[src[i]! + 1]!++; offsets[dst[i]! + 1]!++; }
  for (let i = 1; i <= nNodes; i++) offsets[i]! += offsets[i - 1]!;
  const cursor = offsets.slice(), targets = new Uint32Array(nEdges * 2);
  for (let i = 0; i < nEdges; i++) { const a = src[i]!, b = dst[i]!; targets[cursor[a]!++] = b; targets[cursor[b]!++] = a; }
  const keys = new Set([...d.columns, ...d.groups.flatMap(g => declaredGroupColumn(g) ?? []), ...d.colors.flatMap(c => predicateColumn(c.predicate) ?? [])]);
  const columns: Record<string, DictionaryColumn> = Object.create(null);
  for (const key of keys) columns[key] = propertyColumn(nodes, key);
  const folders = new Map<string, [number, number]>();
  if (nNodes) folders.set('', [0, nNodes]);
  let lastDir = '';
  const activeRanges: [number, number][] = [];
  for (let i = 0; i < nNodes; i++) {
    const path = paths[i]!, slash = path.lastIndexOf('/');
    if (slash <= 0) { lastDir = ''; activeRanges.length = 0; continue; }
    if (slash === lastDir.length && path.startsWith(lastDir)) {
      for (let k = 0; k < activeRanges.length; k++) activeRanges[k]![1] = i + 1;
    } else {
      lastDir = path.slice(0, slash); activeRanges.length = 0;
      let pos = 0;
      for (;;) {
        const next = lastDir.indexOf('/', pos);
        const dir = next < 0 ? lastDir : lastDir.slice(0, next);
        let entry = folders.get(dir);
        if (entry) entry[1] = i + 1; else folders.set(dir, entry = [i, i + 1]);
        activeRanges.push(entry);
        if (next < 0) break;
        pos = next + 1;
      }
    }
  }
  const groups = d.groups.map(g => {
    // Already canonicalised and interned above; preserve independent mutable column ownership.
    if (g.from === 'key') { const c = columns[g.key]!; return { values: c.values.slice(), codes: c.codes.slice(), encoded: true }; }
    if (g.from === 'folder') return { ...folderColumn(paths, g.depth, g.prefix), encoded: false };
    return expressionGroup({ paths, identities, columns, offsets, folders } as Projection, lowerGroup(g));
  });
  const tc = remapDictionary(typeDict, new Uint32Array(rawType)), key = d.hierarchy?.parentProperty;
  let up: Projection['up'];
  if (key) {
    const upOffsets = new Uint32Array(nNodes + 1), upTargets: number[] = [];
    for (let i = 0; i < nNodes; i++) {
      const pv = nodes[i]!.properties[key];
      if (typeof pv === 'string') {
        const t = references.get(pv);
        if (t !== undefined && t !== i) upTargets.push(t);
      } else if (pv !== undefined && pv !== null) {
        const start = upTargets.length;
        for (const ref of values(pv)) {
          const t = references.get(ref);
          if (t !== undefined && t !== i && !upTargets.includes(t, start)) upTargets.push(t);
        }
      }
      upOffsets[i + 1] = upTargets.length;
    }
    up = { offsets: upOffsets, targets: new Uint32Array(upTargets) };
  }
  const ik = d.interest?.property;
  return { up, interest: ik === undefined ? undefined : interestColumn(nodes.map(r => r.properties[ik])), tint: anyTint ? new Uint8Array(tint) : undefined, paths, identities, carrierPaths, offsets, targets,
    source: new Uint32Array(src), target: new Uint32Array(dst), type: tc.codes, carrier: new Uint32Array(carrier), rule: new Uint32Array(rule), carrierNodes: new Uint32Array(carrierNodesArr), types: tc.values,
    columns, groups, folders, unresolved, quarantined, dropped, missed, ruleNotes };
}
/** Rank-normalise finite numbers to [0, 1] (scale-free, outlier-proof); anything else is NaN. */
export function interestColumn(values: readonly unknown[]): Float32Array {
  const out = new Float32Array(values.length).fill(NaN), at: number[] = [];
  for (let i = 0; i < values.length; i++) { const v = values[i]; if (typeof v === 'number' && Number.isFinite(v)) at.push(i); }
  at.sort((a, b) => (values[a] as number) - (values[b] as number) || a - b);
  for (let i = 0; i < at.length;) {
    let j = i; while (j + 1 < at.length && values[at[j + 1]!] === values[at[i]!]) j++;
    const q = at.length > 1 ? (i + j) / 2 / (at.length - 1) : 1;
    for (let k = i; k <= j; k++) out[at[k]!] = q;
    i = j + 1;
  }
  return out;
}
export function filterNodes(p: Projection, predicate?: Predicate): Uint8Array {
  return predicate ? expressionFilter(p, lowerPredicate(predicate)) : new Uint8Array(p.paths.length).fill(1);
}
export function edgeVisibility(p: Projection, nodes: Uint8Array): Uint8Array {
  return Uint8Array.from(p.source, (s, i) => nodes[s] && nodes[p.target[i]!] ? 1 : 0);
}
export function colorGroups(p: Projection, d: GraphDeclaration): Uint32Array {
  const out = new Uint32Array(p.paths.length); out.fill(d.colors.length);
  d.colors.forEach((c, group) => { const bits = filterNodes(p, c.predicate); for (let i = 0; i < bits.length; i++) if (bits[i] && out[i] === d.colors.length) out[i] = group; });
  return out;
}
export interface Aggregate { labels: string[]; counts: Uint32Array; positions: Float32Array; edges: { source: number; target: number; type: number; count: number }[] }
export function aggregate(p: Projection, positions: Float32Array, visible: Uint8Array, level = 0): Aggregate {
  const g = p.groups[level] ?? { values: ['All notes'], codes: new Uint32Array(p.paths.length) };
  const counts = new Uint32Array(g.values.length), xy = new Float32Array(g.values.length * 2), edges = new Map<string, Aggregate['edges'][number]>();
  for (let i = 0; i < p.paths.length; i++) if (visible[i]) { const k = g.codes[i]!; counts[k]!++; xy[k * 2]! += positions[i * 2]!; xy[k * 2 + 1]! += positions[i * 2 + 1]!; }
  for (let k = 0; k < counts.length; k++) if (counts[k]) { xy[k * 2]! /= counts[k]!; xy[k * 2 + 1]! /= counts[k]!; }
  for (let i = 0; i < p.source.length; i++) {
    if (!visible[p.source[i]!] || !visible[p.target[i]!]) continue;
    const a = g.codes[p.source[i]!]!, b = g.codes[p.target[i]!]!, t = p.type[i]!;
    const key = `${a}:${b}:${t}`, old = edges.get(key);
    if (old) old.count++; else edges.set(key, { source: a, target: b, type: t, count: 1 });
  }
  return { labels: g.values, counts, positions: xy, edges: [...edges.values()] };
}
export function storageBytes(p: Projection): number {
  return [p.offsets, p.targets, p.source, p.target, p.type, p.carrier, ...Object.values(p.columns).map(c => c.codes), ...p.groups.map(g => g.codes)].reduce((n, a) => n + a.byteLength, 0);
}

export function folderColumn(paths: readonly string[], depth: number, prefix?: import('./declaration').FolderPath): DictionaryColumn {
  const base = prefix === undefined ? '' : folderPath(prefix), baseSlash = base ? base + '/' : '';
  const n = paths.length, codes = new Uint32Array(n), dict: string[] = [], map = new Map<string, number>();
  let lastParent: string | undefined, lastCode = 0;
  for (let i = 0; i < n; i++) {
    const path = paths[i]!, slash = path.lastIndexOf('/'), parent = slash > 0 ? path.slice(0, slash) : '';
    if (parent === lastParent) { codes[i] = lastCode; continue; }
    lastParent = parent;
    const label = base && parent !== base && !parent.startsWith(baseSlash) ? '(outside prefix)' : (base ? parent.slice(base.length).replace(/^\//, '') : parent).split('/').filter(Boolean).slice(0, depth).join('/') || '(root)';
    let code = map.get(label);
    if (code === undefined) { code = dict.length; dict.push(label); map.set(label, code); }
    codes[i] = lastCode = code;
  }
  return remapDictionary(dict, codes);
}
