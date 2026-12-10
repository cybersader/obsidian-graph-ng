import { canonical, identityDeclaration, groupColumn, layoutDeclaration, predicateColumn, sha256, type GraphDeclaration } from './declaration';
import type { FactRow } from './projection';
import type { LayoutOptions } from './layout';
import { layoutIdentity } from './layout-options';
function schemaLists(d: GraphDeclaration) {
  const keys = [...new Set([...d.identity.map(i => i.key), ...d.columns, ...(d.hierarchy ? [d.hierarchy.parentProperty] : []),
    ...d.groups.flatMap(g => groupColumn(g) ?? []),
    ...d.colors.flatMap(c => predicateColumn(c.predicate) ?? []),
    ...d.edges.flatMap(e => e.kind === 'reified' ? [e.sourceProperty, e.targetProperty, ...(e.typeProperty ? [e.typeProperty] : [])] : e.kind === 'inline' ? [e.key] : [])])].sort();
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
  return '[' + ordered.map(row => {
    const props = row.properties; let pStr = '';
    for (let k = 0; k < keys.length; k++) if (Object.hasOwn(props, keys[k]!)) pStr += (pStr ? ',' : '') + kp[k]! + canonical(props[keys[k]!]);
    const head = producers.length ? `"links":{${producers.map((pr, p) => {
      const list = row.links?.[pr];
      return pp[p]! + (!list?.length ? '[]' : JSON.stringify(list.length > 1 && list.some((x, j) => j > 0 && list[j - 1]! > x) ? [...list].sort() : list));
    }).join(',')}},` : '';
    return `{${head}"path":${JSON.stringify(row.path)},"properties":{${pStr}}}`;
  }).join(',') + ']';
}
export async function generationKey(rows: readonly FactRow[], declaration: GraphDeclaration, layout: LayoutOptions, producer: string, precomputedRows?: string): Promise<string> {
  declaration = layoutDeclaration(declaration, layout.force.familyPull > 0);
  const payload = `{"declaration":${canonical(identityDeclaration(declaration))},"layout":${canonical(layoutIdentity(layout))},"producer":${JSON.stringify(producer)},"rows":${precomputedRows ?? canonicalRows(rows, declaration)}}`;
  return sha256(new TextEncoder().encode(payload));
}
