import type { Incidence } from './connection-card';
import type { RenderProjection } from './render-projection';
import { registerAction } from './interaction';

type Columns = Pick<RenderProjection, 'source' | 'target' | 'type' | 'types' | 'carrier' | 'carrierNodes'>;
/** One step between notes: one relationship row, or two rows through a relationship-note dot
 * (`carrier`, else -1). The dot is transparent: it is never a step of its own. */
export interface Hop { from: number; to: number; edges: number[]; carrier: number }
export type PathResult = { hops: Hop[] } | { reason: 'none' | 'limit' };
export const MAX_HOPS = 6, MAX_SCAN = 200000, MAX_ALTERNATES = 3;
export const OUTCOME = { none: `No path within ${MAX_HOPS} steps`, limit: 'Search limit reached' };
export interface PathLimits { hops?: number; scan?: number; nodes?: ReadonlySet<number>; edges?: ReadonlySet<number> }

/** Shortest path between two drawn notes: a level-synchronous bidirectional BFS over the incident
 * index, expanding the smaller frontier. Only type-visible rows (`on`) between visible notes
 * (`vis`) count; blocked `nodes`/`edges` are skipped. At most `hops` steps and `scan` incident
 * entries; past the scan budget the outcome is 'limit', never a silent partial answer. */
export function findPath(from: number, to: number, inc: Incidence, p: Columns, on: ArrayLike<number>, vis: ArrayLike<number>, limits: PathLimits = {}): PathResult {
  const max = limits.hops ?? MAX_HOPS, bn = limits.nodes, be = limits.edges; let budget = limits.scan ?? MAX_SCAN;
  if (from === to || !vis[from] || !vis[to]) return { reason: 'none' };
  const n = inc.offsets.length - 1, offsets = inc.offsets, incEdges = inc.edges;
  const own = (e: number, c: number) => !!p.carrierNodes[c] && p.carrier[e]! + 1 === p.carrierNodes[c];
  const other = (e: number, a: number) => p.source[e] === a ? p.target[e]! : p.source[e]!;
  const ok = (e: number, v: number) => !!on[e] && !!vis[v] && !be?.has(e) && !bn?.has(v);
  // Flat visited bitmask (1 = side 0, 2 = side 1) and parent tables: zero Hop allocations during search.
  const mark = new Uint8Array(n); mark[from] = 1; mark[to] = 2;
  const pFrom = new Int32Array(n).fill(-1), pE1 = new Int32Array(n), pE2 = new Int32Array(n), pCar = new Int32Array(n).fill(-1);
  const fronts = [[from], [to]], depth = [0, 0];
  let meet = -1, mSide = 0, mFrom = -1, mE1 = -1, mE2 = -1, mCar = -1;
  while (depth[0]! + depth[1]! < max) {
    const s = fronts[0]!.length <= fronts[1]!.length ? 0 : 1, bit = s ? 2 : 1, otherBit = s ? 1 : 2;
    const front = fronts[s]!;
    if (!front.length) break;
    const next: number[] = [];
    const record = (u: number, dest: number, e1: number, e2: number, car: number): boolean => {
      const m = mark[dest]!;
      if (m & bit) return false;
      if (m & otherBit) { meet = dest; mSide = s; mFrom = u; mE1 = e1; mE2 = e2; mCar = car; return true; }
      mark[dest] = bit; pFrom[dest] = u; pE1[dest] = e1; pE2[dest] = e2; pCar[dest] = car;
      next.push(dest);
      return false;
    };
    for (let fi = 0; fi < front.length && meet < 0; fi++) {
      const u = front[fi]!;
      for (let j = offsets[u]!, end = offsets[u + 1]!; j < end; j++) {
        if (--budget < 0) return { reason: 'limit' };
        const e = incEdges[j]!, v = other(e, u);
        if (v === u || !ok(e, v)) continue;
        if (!p.carrierNodes[v] || v === from || v === to) {
          if (record(u, v, e, -1, -1)) break;
          continue;
        }
        if (own(e, v)) {
          let hit = false;
          for (let k = offsets[v]!, kend = offsets[v + 1]!; k < kend; k++) {
            if (--budget < 0) return { reason: 'limit' };
            const f = incEdges[k]!, w = other(f, v);
            if (f !== e && w !== u && w !== v && own(f, v) && (!p.carrierNodes[w] || w === from || w === to) && ok(f, w)) {
              if (record(u, w, e, f, v)) { hit = true; break; }
            }
          }
          if (hit) break;
        }
      }
    }
    // Level-synchronous: no path is shorter than the current depths, so the first meeting is shortest.
    if (meet >= 0) {
      const hops: Hop[] = [];
      const toHop = (u: number, dest: number, e1: number, e2: number, car: number, rev: boolean): Hop => {
        const edges = e2 < 0 ? [e1] : rev ? [e2, e1] : [e1, e2];
        return rev ? { from: dest, to: u, edges, carrier: car } : { from: u, to: dest, edges, carrier: car };
      };
      const left = mSide ? meet : mFrom, right = mSide ? mFrom : meet;
      for (let v = left; pFrom[v]! >= 0; v = pFrom[v]!) hops.unshift(toHop(pFrom[v]!, v, pE1[v]!, pE2[v]!, pCar[v]!, false));
      hops.push(toHop(mFrom, meet, mE1, mE2, mCar, Boolean(mSide)));
      for (let v = right; pFrom[v]! >= 0; v = pFrom[v]!) hops.push(toHop(pFrom[v]!, v, pE1[v]!, pE2[v]!, pCar[v]!, true));
      return { hops };
    }
    depth[s]!++; fronts[s] = next;
  }
  return { reason: 'none' };
}
/** The next path sharing no inner note, relationship-note dot or relationship row with `previous`. */
export function alternatePath(from: number, to: number, inc: Incidence, p: Columns, on: ArrayLike<number>, vis: ArrayLike<number>, previous: readonly Hop[][], limits: PathLimits = {}) {
  const nodes = new Set<number>(), edges = new Set<number>();
  for (const hops of previous) for (const h of hops) { if (h.to !== to) nodes.add(h.to); if (h.carrier >= 0) nodes.add(h.carrier); for (const e of h.edges) edges.add(e); }
  return findPath(from, to, inc, p, on, vis, { ...limits, nodes, edges });
}
/** Notes along the path, start first (relationship-note dots excluded). */
export const pathNotes = (hops: readonly Hop[]) => hops.length ? [hops[0]!.from, ...hops.map(h => h.to)] : [];
export interface HopRow { step: number; from: number; to: number; type: string; reverse: boolean; carrier: number }
/** The card's hop list: note, relationship type (reverse when walked against its direction), next note. */
export const hopRows = (hops: readonly Hop[], p: Pick<Columns, 'source' | 'type' | 'types'>): HopRow[] => hops.map((h, i) => ({ step: i + 1, from: h.from, to: h.to, type: p.types[p.type[h.edges[0]!]!] || 'relationship', reverse: p.source[h.edges[0]!] !== h.from, carrier: h.carrier }));

registerAction({ id: 'find-path', order: 205.5, label: 'Find path to…', menu: true, when: ({ host, node }) => host.selected >= 0 && node >= 0 && node !== host.selected, run: ({ host, node }) => host.findPath(host.selected, node) });
