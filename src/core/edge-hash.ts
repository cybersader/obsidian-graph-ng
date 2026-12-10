import type { Projection } from './projection';
let a = 0, b = 0;
const ch = (c: number) => { a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822519); };
const raw = (s: string) => { for (let k = 0; k < s.length; k++) ch(s.charCodeAt(k)); };
const str = (s: string | undefined) => {
  if (s === undefined) { raw('null'); return; }
  const a0 = a, b0 = b; ch(34);
  for (let j = 0; j < s.length; j++) { const c = s.charCodeAt(j); if (c < 32 || c === 34 || c === 92 || (c & 0xf800) === 0xd800) { a = a0; b = b0; raw(JSON.stringify(s)); return; } ch(c); }
  ch(34);
};
/** Two independently seeded 32-bit FNV lanes. Layout hints only, not an authenticity proof. */
export function hashEdge(key: string): [number, number] {
  a = 2166136261; b = 3339675911; raw(key); return [a >>> 0, b >>> 0];
}
/** Streaming FNV-1a matching hashEdge(JSON.stringify([id_s, id_t, type, carrier])) bit-for-bit. */
export function edgeHashes(p: Projection): Uint32Array {
  const { source: src, target: dst, type: ty, carrier: car, identities: ids, types, carrierPaths: cp } = p;
  const result = new Uint32Array(src.length * 2);
  for (let i = 0; i < src.length; i++) {
    a = 2166136261; b = 3339675911;
    ch(91); str(ids[src[i]!]!); ch(44); str(ids[dst[i]!]!); ch(44); str(types[ty[i]!]!); ch(44); str(cp[car[i]!]); ch(93);
    result[i * 2] = a >>> 0; result[i * 2 + 1] = b >>> 0;
  }
  return result;
}
/** Open-addressed 64-bit pair hash set with zero per-edge string allocations. */
export function edgeHashSet(keys: Uint32Array) {
  let cap = 16; while (cap < keys.length) cap <<= 1;
  const mask = cap - 1, used = new Uint8Array(cap), ka = new Uint32Array(cap), kb = new Uint32Array(cap);
  const probe = (a: number, b: number) => { let s = (a ^ b) & mask; while (used[s] && (ka[s] !== a || kb[s] !== b)) s = (s + 1) & mask; return s; };
  for (let i = 0; i < keys.length; i += 2) { const a = keys[i]!, b = keys[i + 1]!, s = probe(a, b); used[s] = 1; ka[s] = a; kb[s] = b; }
  return { has: (a: number, b: number) => !!used[probe(a, b)] };
}
