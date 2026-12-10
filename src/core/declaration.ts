import { checked, expressionReferences, groupIdentity, predicateIdentity, print } from './expr/engine';
import { validateTransform, type DerivedTransform } from './derive';
export type Scalar = string | number | boolean | null;
export type FolderPath = string | string[];
export const folderPath = (path: FolderPath) => (Array.isArray(path) ? path.join('/') : path).replace(/\/+$/, '');
export type Predicate = { kind: 'expr'; expr: string } | { kind: 'eq'; key: string; value: Scalar } | { kind: 'in'; key: string; values: Scalar[] } | { kind: 'exists'; key: string } | { kind: 'folder'; prefix: FolderPath };
/** Property column a predicate reads, if any. Folder predicates read paths only. */
export const predicateColumn = (p: Predicate): string | string[] | undefined => p.kind === 'expr' ? expressionReferences(p.expr) : p.kind === 'folder' ? undefined : p.key;
/** Colors and focus emphasis are presentation. Layout/cache identity excludes them, so a legend or
 * highlight edit never reseeds or relayouts. Absent fields keep historical digest bytes. */
export const layoutDeclaration = (d: GraphDeclaration, family = false): GraphDeclaration => {
  const { hierarchy: _, groupContext: __, interest: ___, ...rest } = d;
  return { ...rest, ...(family && d.hierarchy ? { hierarchy: d.hierarchy } : {}), colors: [], edges: d.edges.map(e => { const { highlight: _h, ...x } = e as EdgeDeclaration & { highlight?: unknown }; return x as EdgeDeclaration; }) };
};
export type EdgeDeclaration =
  | { name: string; kind: 'reified'; sourceProperty: string; targetProperty: string; typeProperty?: string; type?: string; highlight?: 'tint' }
  | { name: string; kind: 'inline'; key: string; type: string }
  | { name: string; kind: 'producer'; producer: string; type: string };
export type GroupSource = { from: 'expr'; expr: string } | { from: 'key'; key: string } | { from: 'folder'; depth: number; prefix?: FolderPath } | { from: 'derived'; key: string; transform: DerivedTransform };
/** Property read by a group source; `$identity`/`$path` derive from built-in node text. */
export const groupColumn = (g: GroupSource): string | string[] | undefined => g.from === 'expr' ? expressionReferences(g.expr) : g.from === 'folder' || (g.from === 'derived' && g.key.startsWith('$')) ? undefined : g.key;
/** Recognized compiled shapes retain historical digest bytes across an upgrade. */
export const identityDeclaration = (d: GraphDeclaration) => ({ ...d, groups: d.groups.map(groupIdentity), colors: d.colors.map(c => ({ ...c, predicate: predicateIdentity(c.predicate) })) });
export interface GraphDeclaration {
  version: 2;
  identity: { key: string }[];
  edges: EdgeDeclaration[];
  groups: GroupSource[];
  display: { reifiedAsNodes: boolean };
  columns: string[];
  carrierResolvers?: { kind: string; key: string }[];
  colors: { name: string; color: string; predicate: Predicate }[];
  /** Folders left out of the graph entirely, before identity: archives, templates, copies. */
  exclude?: FolderPath[];
  /** Optional focus emphasis: a property whose scalar value(s) name the parent's identity. */
  hierarchy?: { parentProperty: string };
  /** Optional focus emphasis: other members of the focus's current group form a faint tier. */
  groupContext?: boolean;
  /** Optional ranking hint: a property holding a finite number; higher means more interesting. Presentation only. */
  interest?: { property: string };
}
export const defaultDeclaration = (producer: string): GraphDeclaration => ({
  version: 2, identity: [], edges: [{ name: 'links', kind: 'producer', producer, type: 'link' }],
  groups: [{ from: 'folder', depth: 1 }], display: { reifiedAsNodes: false }, columns: [], colors: [], carrierResolvers: [{ kind: 'note-path', key: '$path' }],
});
export const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function record(v: unknown): asserts v is Record<string, unknown> {
  if (!isObj(v)) fail('Expected an object');
}
function text(v: unknown): asserts v is string {
  if (typeof v !== 'string' || !v.trim()) fail('Expected a nonempty string');
}
function only(v: Record<string, unknown>, keys: string) {
  const allowed = keys.split(' ');
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`Unknown field: ${k}`);
}
const isScalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v) && (typeof v !== 'number' || Number.isFinite(v));
export function validatePredicate(v: unknown): asserts v is Predicate {
  record(v);
  if (v.kind === 'expr') { only(v, 'kind expr'); text(v.expr); checked(v.expr, 'filter'); } else if (v.kind === 'eq') {
    only(v, 'kind key value'); text(v.key);
    if (!isScalar(v.value)) fail(typeof v.value === 'number' ? 'Equality number must be finite' : 'Equality value must be scalar');
  } else if (v.kind === 'in') {
    only(v, 'kind key values'); text(v.key);
    if (!Array.isArray(v.values) || v.values.length > 10000 || v.values.some(x => !isScalar(x))) fail('Membership values must be at most 10,000 finite scalars');
  } else if (v.kind === 'exists') {
    only(v, 'kind key'); text(v.key);
  } else if (v.kind === 'folder') {
    only(v, 'kind prefix');
    validateFolderPath(v.prefix);
  } else fail('Unknown predicate kind');
}
export function validateDeclaration(v: unknown): asserts v is GraphDeclaration {
  record(v); only(v, 'version identity edges groups display columns colors carrierResolvers exclude hierarchy groupContext interest');
  if (v.version !== 2) fail('Declaration version must be 2');
  for (const k of 'identity edges groups columns colors'.split(' ')) if (!Array.isArray(v[k])) fail(`${k} must be an array`);
  for (const i of v.identity as unknown[]) { record(i); only(i, 'key'); text(i.key); }
  const names = new Set<string>();
  for (const e of v.edges as unknown[]) {
    record(e); text(e.name); if (names.has(e.name)) fail(`Duplicate edge declaration: ${e.name}`); names.add(e.name);
    if (e.kind === 'reified') {
      only(e, 'name kind sourceProperty targetProperty typeProperty type highlight'); text(e.sourceProperty); text(e.targetProperty);
      if (e.typeProperty !== undefined) text(e.typeProperty); if (e.type !== undefined) text(e.type);
      if (e.highlight !== undefined && e.highlight !== 'tint') fail('Edge highlight must be tint');
    } else if (e.kind === 'inline') { only(e, 'name kind key type'); text(e.key); text(e.type); }
    else if (e.kind === 'producer') { only(e, 'name kind producer type'); text(e.producer); text(e.type); }
    else fail('Unknown edge kind');
  }
  for (const g of v.groups as unknown[]) {
    record(g);
    if (g.from === 'expr') { only(g, 'from expr'); text(g.expr); checked(g.expr); } else if (g.from === 'key') { only(g, 'from key'); text(g.key); }
    else if (g.from === 'folder') { only(g, 'from depth prefix'); if (g.prefix !== undefined) validateFolderPath(g.prefix); if (!isInt(g.depth) || (g.depth as number) < 1) fail('Folder depth must be a positive integer'); }
    else if (g.from === 'derived') validateDerivedGroup(g);
    else fail('Group sources are key, folder or derived');
  }
  record(v.display); only(v.display, 'reifiedAsNodes'); if (typeof v.display.reifiedAsNodes !== 'boolean') fail('reifiedAsNodes must be boolean');
  for (const key of v.columns as unknown[]) text(key);
  if (v.carrierResolvers !== undefined) {
    if (!Array.isArray(v.carrierResolvers)) fail('carrierResolvers must be an array');
    const kinds = new Set<string>();
    for (const resolver of v.carrierResolvers) { record(resolver); only(resolver, 'kind key'); text(resolver.kind); text(resolver.key); if (kinds.has(resolver.kind)) fail('Duplicate carrier resolver'); kinds.add(resolver.kind); }
  }
  if (v.hierarchy !== undefined) { record(v.hierarchy); only(v.hierarchy, 'parentProperty'); text(v.hierarchy.parentProperty); }
  if (v.interest !== undefined) { record(v.interest); only(v.interest, 'property'); text(v.interest.property); }
  if (v.groupContext !== undefined && typeof v.groupContext !== 'boolean') fail('groupContext must be boolean');
  if (v.exclude !== undefined) { if (!Array.isArray(v.exclude) || v.exclude.length > 64) fail('exclude must be at most 64 folders'); for (const f of v.exclude) { validateFolderPath(f); if (!folderPath(f as FolderPath)) fail('exclude folders must be nonempty'); } }
  for (const c of v.colors as unknown[]) { record(c); only(c, 'name color predicate'); text(c.name); if (typeof c.color !== 'string' || !/^(?:#[0-9a-f]{6}(?:[0-9a-f]{2})?|var\(--[a-z0-9-]+\))$/i.test(c.color)) fail('Color must be #rrggbb[aa] or var(--name)'); validatePredicate(c.predicate); }
}
export function fail(message?: string): never { throw Error(message); }
export const isInt = Number.isSafeInteger;
export const sha256 = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))].map(x => x.toString(16).padStart(2, '0')).join('');
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
}
export const utf8 = new TextEncoder();
export const utf8Decode = new TextDecoder('utf-8', { fatal: true });
export const digest = (v: unknown): Promise<string> => sha256(utf8.encode(canonical(v)));

function validateFolderPath(value: unknown): asserts value is FolderPath {
  if (Array.isArray(value)) {
    if (value.some(segment => typeof segment !== 'string' || !segment || segment.includes('/') || segment === '.' || segment === '..' || segment.includes('\\'))) fail('Expected relative folder segments');
  } else if (typeof value !== 'string' || value.startsWith('/') || value.includes('\\') || value.split('/').some(s => s === '..' || s === '.')) fail('Expected relative folder prefix');
}
/** Input compatibility only. Persist and export version 2, never the legacy *Key fields. */
export function migrateDeclaration(value: unknown): GraphDeclaration {
  record(value); const d = structuredClone(value);
  if (d.version === 1) {
    if (!Array.isArray(d.edges)) fail('edges must be an array');
    for (const edge of d.edges) {
      record(edge);
      for (const [old, current] of [['sourceKey', 'sourceProperty'], ['targetKey', 'targetProperty'], ['typeKey', 'typeProperty']]) {
        if (Object.hasOwn(edge, old!)) { if (Object.hasOwn(edge, current!)) fail('Ambiguous legacy edge fields'); edge[current!] = edge[old!]; delete edge[old!]; }
      }
    }
    // Legacy prefixes used host-style separators and optional current-folder segments.
    // Normalize those only; parent traversal and absolute roots are never resolved.
    const legacyPrefix = (prefix: unknown) => {
      if (typeof prefix !== 'string') return prefix;
      const path = prefix.replace(/\\/g, '/');
      if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').includes('..')) fail('Invalid legacy folder prefix');
      return path.split('/').filter(segment => segment && segment !== '.');
    };
    if (Array.isArray(d.colors)) for (const color of d.colors) if (color?.predicate?.kind === 'folder') color.predicate.prefix = legacyPrefix(color.predicate.prefix);
    if (Array.isArray(d.groups)) for (const group of d.groups) if (group?.from === 'folder' && group.prefix !== undefined) group.prefix = legacyPrefix(group.prefix);
    d.version = 2;
  }
  validateDeclaration(d);
  // Keep strings valid input, but persist folder paths as segments so ordinary long
  // multi-folder paths are not mistaken for credential-shaped opaque tokens.
  for (const color of d.colors) canonicalPredicate(color.predicate);
  for (const group of d.groups) if (group.from === 'expr') group.expr = print(checked(group.expr));
  for (const group of d.groups) if (group.from === 'folder' && typeof group.prefix === 'string') group.prefix = folderPath(group.prefix).split('/').filter(Boolean);
  return d;
}

/** Persist folder prefixes as segments, the settings-sharing-safe representation. */
export function canonicalPredicate(p: Predicate): Predicate {
  if (p.kind === 'expr') p.expr = print(checked(p.expr, 'filter'));
  if (p.kind === 'folder' && typeof p.prefix === 'string') p.prefix = folderPath(p.prefix).split('/').filter(Boolean);
  return p;
}

export function validateDerivedGroup(g: Record<string, unknown>) {
  only(g, 'from key transform'); text(g.key);
  if (g.key.startsWith('$') && g.key !== '$identity' && g.key !== '$path') fail('Derived built-in sources are $identity and $path');
  validateTransform(g.transform);
}
