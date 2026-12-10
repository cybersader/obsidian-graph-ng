import { fail, isInt, isObj } from "./declaration";
import type { Projection, FactRow } from './projection';
import type { GraphDeclaration } from './declaration';
/** graph-projection v0 (draft). Opaque carrier ids are resolved by a declaration, never guessed. */
export interface GroupProjection {
  schema?: string;
  producer?: { name: string; projection: string; asOf: string };
  groups: { id: string; label: string; count: number; key?: string; openPath?: string; identityPrefix?: string }[];
  groupEdges: { a: string; b: string; total: number; typeCounts: Record<string, number>;
    directional?: { aToB: Record<string, number>; bToA: Record<string, number> };
    carriers: { kind: string; ids: string[] } }[];
  coverage?: Record<string, unknown>;
}
function counts(v: unknown): asserts v is Record<string, number> {
  if (!isObj(v)) fail('Expected a type-count object');
  for (const n of Object.values(v)) if (!isInt(n) || (n as number) < 0) fail('Type counts must be nonnegative integers');
}
export interface ProjectionLimits { groups: number; pairs: number; carriers: number }
export function validateGroupProjection(v: unknown, limits: ProjectionLimits = { groups: 0, pairs: 0, carriers: 0 }): asserts v is GroupProjection {
  if (!v || typeof v !== 'object') fail('Projection must be an object');
  const p = v as GroupProjection;
  if (!Array.isArray(p.groups) || !Array.isArray(p.groupEdges)) fail('Projection requires groups and groupEdges arrays');
  if (limits.groups > 0 && p.groups.length > limits.groups) fail(`Projection group limit exceeded (${limits.groups})`);
  if (limits.pairs > 0 && p.groupEdges.length > limits.pairs) fail(`Projection pair limit exceeded (${limits.pairs})`);
  let carrierCount = 0;
  if (p.schema !== undefined && typeof p.schema !== 'string') fail('schema must be a string');
  if (p.producer !== undefined && (!p.producer || ['name', 'projection', 'asOf'].some(k => typeof p.producer![k as keyof typeof p.producer] !== 'string'))) fail('Invalid producer');
  const ids = new Set<string>();
  for (const g of p.groups) {
    if (!g || typeof g.id !== 'string' || !g.id || typeof g.label !== 'string' || !isInt(g.count) || g.count < 0 || ids.has(g.id)) fail('Invalid or duplicate group');
    if ((g.key !== undefined && typeof g.key !== 'string') || (g.openPath !== undefined && typeof g.openPath !== 'string') || (g.identityPrefix !== undefined && typeof g.identityPrefix !== 'string')) fail('Invalid group navigation');
    ids.add(g.id);
  }
  const pairs = new Set<string>();
  for (const e of p.groupEdges) {
    const key = JSON.stringify([e?.a, e?.b].sort());
    if (!e || !ids.has(e.a) || !ids.has(e.b) || pairs.has(key) || !e.carriers || typeof e.carriers.kind !== 'string' || !Array.isArray(e.carriers.ids) || e.carriers.ids.some(c => typeof c !== 'string')) fail('Invalid or duplicate group edge');
    carrierCount += e.carriers.ids.length;
    if (limits.carriers > 0 && carrierCount > limits.carriers) fail(`Projection carrier limit exceeded (${limits.carriers})`);
    counts(e.typeCounts);
    if (!isInt(e.total) || e.total !== Object.values(e.typeCounts).reduce((a, b) => a + b, 0)) fail('Edge total must equal type counts');
    if (e.directional !== undefined) {
      counts(e.directional.aToB); counts(e.directional.bToA);
      const types = new Set([...Object.keys(e.typeCounts), ...Object.keys(e.directional.aToB), ...Object.keys(e.directional.bToA)]);
      const own = (counts: Record<string, number>, type: string) => Object.hasOwn(counts, type) ? counts[type]! : 0;
      for (const type of types) if (own(e.directional.aToB, type) + own(e.directional.bToA, type) !== own(e.typeCounts, type)) fail('Directional counts must sum to type counts');
    }
    pairs.add(key);
  }
}
export interface GroupContribution { source: string; target: string; type: string; carrier?: string }
export const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort());
/** No visibility mask or details=false requests only the group summary (no per-edge contribution objects). */
export function contractGroups(p: Projection, visible: undefined, level?: number, details?: false, hiddenType?: Uint8Array): { projection: GroupProjection; contributions: undefined; members: undefined };
export function contractGroups(p: Projection, visible: Uint8Array, level?: number, details?: true, hiddenType?: Uint8Array): { projection: GroupProjection; contributions: Map<string, GroupContribution[]>; members: Map<string, number[]> };
export function contractGroups(p: Projection, visible: Uint8Array | undefined, level?: number, details?: boolean, hiddenType?: Uint8Array): { projection: GroupProjection; contributions: Map<string, GroupContribution[]> | undefined; members: Map<string, number[]> | undefined };
export function contractGroups(p: Projection, visible: Uint8Array | undefined, level = 0, details = Boolean(visible), hiddenType?: Uint8Array): {
  projection: GroupProjection; contributions: Map<string, GroupContribution[]> | undefined; members: Map<string, number[]> | undefined;
} {
  const { codes, values, encoded } = p.groups[level] ?? { values: ['All notes'], codes: new Uint32Array(p.paths.length), encoded: false };
  const G = values.length, groups = values.map((label, id) => { let display = label; if (encoded) { try { const parsed: unknown = JSON.parse(label); if (typeof parsed === 'string') display = parsed; } catch { /* Missing-property sentinel is not JSON. */ } } return { id: String(id), key: label, label: display, count: 0 }; });
  const members = details ? new Map<string, number[]>() : undefined, contributions = details ? new Map<string, GroupContribution[]>() : undefined;
  for (let i = 0; i < p.paths.length; i++) if (!visible || visible[i]) {
    const g = groups[codes[i]!]!; g.count++;
    if (members) { let m = members.get(g.id); if (!m) members.set(g.id, m = []); m.push(i); }
  }
  const pairs = new Map<number, { edge: GroupProjection['groupEdges'][number]; aCode: number; contrib?: GroupContribution[] }>();
  const { source: src, target: dst, type: ty, types, carrier: car, carrierPaths: cp, paths } = p;
  for (let i = 0; i < src.length; i++) {
    const s = src[i]!, t = dst[i]!, ti = ty[i]!;
    if (visible && (!visible[s] || !visible[t]) || hiddenType?.[ti]) continue;
    const cs = codes[s]!, ct = codes[t]!, lo = cs <= ct ? cs : ct, hi = cs <= ct ? ct : cs, idx = lo * G + hi;
    let entry = pairs.get(idx);
    if (!entry) {
      const idLo = groups[lo]!.id, idHi = groups[hi]!.id, aCode = idLo <= idHi ? lo : hi, a = aCode === lo ? idLo : idHi, b = aCode === lo ? idHi : idLo;
      const edge: GroupProjection['groupEdges'][number] = { a, b, total: 0, typeCounts: Object.create(null), directional: { aToB: Object.create(null), bToA: Object.create(null) }, carriers: { kind: 'note-path', ids: [] } };
      const contrib = contributions ? [] : undefined;
      if (contrib) contributions!.set(JSON.stringify([a, b]), contrib);
      pairs.set(idx, entry = { edge, aCode, contrib });
    }
    const type = types[ti]!, edge = entry.edge;
    edge.total++; edge.typeCounts[type] = (edge.typeCounts[type] ?? 0) + 1;
    const dir = cs === entry.aCode ? edge.directional!.aToB : edge.directional!.bToA; dir[type] = (dir[type] ?? 0) + 1;
    if (entry.contrib) {
      const carrier = cp[car[i]!];
      if (carrier !== undefined) edge.carriers.ids.push(carrier);
      entry.contrib.push({ source: paths[s]!, target: paths[t]!, type, carrier });
    }
  }
  return { projection: { groups: groups.filter(g => g.count), groupEdges: Array.from(pairs.values(), e => e.edge) }, contributions, members };
}
/** Null means absent or ambiguous; no body reads, naming heuristics or ontology-specific keys. */
export function carrierIndexer(d: GraphDeclaration) {
  const lookup = new Map((d.carrierResolvers ?? []).map(r => [r.kind, new Map<string, string | null>()]));
  const add = (row: FactRow) => {
    for (const resolver of d.carrierResolvers ?? []) {
      const value = resolver.key === '$path' ? row.path : row.properties[resolver.key];
      if (value === undefined) continue;
      const index = lookup.get(resolver.kind)!, id = String(value);
      index.set(id, index.has(id) ? null : row.path);
    }
  };
  return { lookup, add };
}
export function indexCarriers(rows: Iterable<FactRow>, d: GraphDeclaration): Map<string, Map<string, string | null>> {
  const index = carrierIndexer(d); for (const row of rows) index.add(row); return index.lookup;
}
export function resolveCarrier(rows: Iterable<FactRow>, d: GraphDeclaration, kind: string, id: string): string | null {
  const resolver = d.carrierResolvers?.find(r => r.kind === kind); if (!resolver) return null;
  let match: string | null = null;
  for (const row of rows) if (resolver.key === '$path' ? row.path === id : row.properties[resolver.key] !== undefined && String(row.properties[resolver.key]) === id) {
    if (match !== null) return null; match = row.path;
  }
  return match;
}
