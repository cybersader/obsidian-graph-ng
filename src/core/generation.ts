import { canonical, identityDeclaration, layoutDeclaration, sha256, type GraphDeclaration } from './declaration';
import { declaredKeys } from './columns';
import type { FactRow } from './projection';
import type { LayoutOptions } from './layout';
import { layoutIdentity } from './layout-options';
function schemaLists(d: GraphDeclaration) {
  // Carrier lookup and interest columns are not generation inputs.
  const keys = declaredKeys({ ...d, carrierResolvers: [], interest: undefined });
  const producers = [...new Set(d.edges.flatMap(e => e.kind === 'producer' ? [e.producer] : []))].sort();
  return { keys, producers };
}
/** Only declared columns/producers participate; unrelated metadata cannot reseed the layout. */
export function declaredFacts(rows: readonly FactRow[], d: GraphDeclaration): FactRow[] {
  const { keys, producers } = schemaLists(d);
  return rows.map(row => {
    const properties: Record<string, unknown> = Object.create(null);
    for (const key of keys) if (Object.hasOwn(row.properties, key)) properties[key] = row.properties[key];
    const links: Record<string, string[]> = Object.create(null);
    for (const producer of producers) links[producer] = [...(row.links?.[producer] ?? [])].sort();
    return { path: row.path, properties, ...(producers.length ? { links } : {}) };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
/** Direct canonical emission matching canonical(declaredFacts(rows, d)) byte-for-byte without cloning rows. */
export function canonicalRows(rows: readonly FactRow[], d: GraphDeclaration): string {
  const { keys, producers } = schemaLists(d), kp = keys.map(k => JSON.stringify(k) + ':'), pp = producers.map(p => JSON.stringify(p) + ':');
  const ordered = rows.some((r, i) => i > 0 && rows[i - 1]!.path > r.path) ? [...rows].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : rows;
  const output = new Array<string>(ordered.length);
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i]!, props = row.properties; let pStr = '', links = '';
    for (let k = 0; k < keys.length; k++) if (Object.hasOwn(props, keys[k]!)) {
      const v = props[keys[k]!];
      pStr += (pStr ? ',' : '') + kp[k]! + (v === null || typeof v !== 'object' ? JSON.stringify(v) ?? 'undefined' : canonical(v));
    }
    for (let p = 0; p < producers.length; p++) {
      const list = row.links?.[producers[p]!];
      links += (p ? ',' : '') + pp[p]! + (!list?.length ? '[]' : JSON.stringify(list.length > 1 && list.some((x, j) => j > 0 && list[j - 1]! > x) ? [...list].sort() : list));
    }
    output[i] = `{${producers.length ? `"links":{${links}},` : ''}"path":${JSON.stringify(row.path)},"properties":{${pStr}}}`;
  }
  return '[' + output.join(',') + ']';
}
export async function generationKey(rows: readonly FactRow[], declaration: GraphDeclaration, layout: LayoutOptions, producer: string, precomputedRows?: string): Promise<string> {
  declaration = layoutDeclaration(declaration, layout.force.familyPull > 0);
  const payload = `{"declaration":${canonical(identityDeclaration(declaration))},"layout":${canonical(layoutIdentity(layout))},"producer":${JSON.stringify(producer)},"rows":${precomputedRows ?? canonicalRows(rows, declaration)}}`;
  return sha256(new TextEncoder().encode(payload));
}
