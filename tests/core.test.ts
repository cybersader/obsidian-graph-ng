import { describe, test, expect } from 'bun:test';
import { buildProjection, filterNodes, edgeVisibility, colorGroups, aggregate, storageBytes, NONE, type FactRow } from '../src/core/projection';
import { canonical, digest, validateDeclaration, defaultDeclaration, validatePredicate, type GraphDeclaration } from '../src/core/declaration';
import { runLayout, DEFAULT_LAYOUT } from '../src/core/layout';
import { incrementalLayout, warmLayout, edgeKeys } from '../src/core/incremental';
import { generationKey } from '../src/core/generation';
import { groupPages, page } from '../src/core/group-page';
import { contractGroups, validateGroupProjection, resolveCarrier, pairKey } from '../src/core/group-projection';
import { SpatialGrid } from '../src/core/grid';
import { defaults, validateSettings } from '../src/settings';
import { exampleDeclaration, fixture } from '../scripts/fixture';
test('key groups reuse dictionary work without aliasing mutable columns or sibling groups', () => {
  const declaration = defaultDeclaration('links'); declaration.columns = []; declaration.groups = [{ from: 'key', key: 'group' }, { from: 'key', key: 'group' }];
  const values = [undefined, null, false, 7, '7', ['a', 'b'], { key: 'value' }];
  const p = buildProjection(values.map((group, i) => ({ path: `${i}.md`, properties: { group } })), declaration), column = p.columns.group!;
  for (const g of p.groups) { expect(g.encoded).toBe(true); expect(g.values).toEqual(column.values); expect(g.codes).toEqual(column.codes); expect(g.values).not.toBe(column.values); expect(g.codes.buffer).not.toBe(column.codes.buffer); }
  expect(p.groups[0]!.codes.buffer).not.toBe(p.groups[1]!.codes.buffer);
  const original = [...column.values]; p.groups[0]!.values[0] = 'changed'; p.groups[0]!.codes.fill(999);
  expect(column.values).toEqual(original); expect(p.groups[1]!.values).toEqual(original); expect(p.groups[1]!.codes).toEqual(column.codes);
});
const d = structuredClone(exampleDeclaration);
const rows: FactRow[] = [
  { path: 'a/one.md', properties: { id: 'one', family: 'Family 1' } },
  { path: 'a/two.md', properties: { id: 'two', family: 'Family 2' } },
  { path: 'ab/three.md', properties: { id: 'three', family: 'Family 1' } },
  { path: 'edges/m.md', properties: { subject_id: 'one', object_id: 'two', predicate: 'matches' } },
  { path: 'edges/parallel.md', properties: { subject_id: 'one', object_id: 'two', predicate: 'related' } },
];
describe('declarations and identity', () => {
  test('neutral defaults and strict JSON validation', () => {
    validateDeclaration(d); validateDeclaration(defaultDeclaration('source@1'));
    expect(() => validateDeclaration({ ...d, magic: true })).toThrow('Unknown field');
    expect(() => validateDeclaration({ ...d, groups: [{ from: 'community' }] })).toThrow();
    expect(() => validateDeclaration({ ...d, identity: [{ key: '' }] })).toThrow();
    expect(() => validatePredicate({ kind: 'eq', key: 'a', value: {} })).toThrow();
    validateSettings(defaults('source@1'));
    expect(() => validateSettings({ ...defaults('s'), nodeSize: 0 })).toThrow();
    expect(() => validateSettings({ ...defaults('s'), groupCurveSamples: 1.5 })).toThrow();
  });
  test('path order deterministic; duplicate identities quarantined, duplicate paths rejected', () => {
    expect(buildProjection(rows, d)).toEqual(buildProjection([...rows].reverse(), d));
    const duplicate = buildProjection([...rows, { path: 'duplicate.md', properties: { id: 'one' } }], d);
    expect(duplicate.quarantined.map(row => row.path)).toEqual(['a/one.md', 'duplicate.md']);
    expect(duplicate.paths).toEqual(['a/two.md', 'ab/three.md']);
    expect(() => buildProjection([...rows, rows[0]!], d)).toThrow('Duplicate path');
  });
  test('path fallback with ordered identity keys', () => {
    const p = buildProjection([{ path: 'a.md', properties: { alt: 'A' } }, { path: 'b.md', properties: {} }], { ...d, identity: [{ key: 'id' }, { key: 'alt' }] });
    expect(p.identities).toEqual(['A', 'b.md']);
  });
  test('canonical and digest stable across key insertion order', async () => { expect(canonical({ z: 1, a: 2 })).toBe(canonical({ a: 2, z: 1 })); expect(await digest(d)).toHaveLength(64); });
});
describe('columnar projection', () => {
  test('reified typed multiedges preserve carriers; symmetric CSR', () => {
    const p = buildProjection(rows, d);
    expect(p.paths.length).toBe(3); expect(p.source.length).toBe(2); expect(p.targets.length).toBe(4);
    expect([...p.offsets]).toEqual([0, 2, 4, 4]); expect(p.types).toEqual(['matches', 'related']);
    expect(p.carrierPaths[p.carrier[0]!]).toBe('edges/m.md'); expect(storageBytes(p)).toBeGreaterThan(0);
  });
  test('reifiedAsNodes is a two-legged note relation', () => { const p = buildProjection(rows, { ...d, display: { reifiedAsNodes: true } }); expect(p.paths.length).toBe(5); expect(p.source.length).toBe(4); });
  test('inline and pinned producers are declared, unresolved refs dropped', () => {
    const p = buildProjection([{ path: 'a.md', properties: { id: 'a', related: ['b', 'missing'] }, links: { 'source@1': ['b.md'] } }, { path: 'b.md', properties: { id: 'b' } }], { ...d, edges: [{ name: 'inline', kind: 'inline', key: 'related', type: 'inline' }, { name: 'producer', kind: 'producer', producer: 'source@1', type: 'body' }] });
    expect(p.source.length).toBe(2); expect(p.unresolved).toBe(1); expect([...p.carrier]).toEqual([NONE, NONE]);
    const wrong = buildProjection([{ path: 'a.md', properties: {}, links: { 'source@2': ['b.md'] } }], defaultDeclaration('source@1')); expect(wrong.source.length).toBe(0);
  });
  test('exact dictionary predicates, folder boundary ranges, visible edges and ordered colors', () => {
    const p = buildProjection(rows, d);
    expect([...filterNodes(p, { kind: 'eq', key: 'family', value: 'Family 1' })]).toEqual([1, 0, 1]);
    expect([...filterNodes(p, { kind: 'folder', prefix: 'a' })]).toEqual([1, 1, 0]);
    expect([...filterNodes(p, { kind: 'folder', prefix: 'absent' })]).toEqual([0, 0, 0]);
    expect([...edgeVisibility(p, new Uint8Array([1, 0, 1]))]).toEqual([0, 0]);
    expect([...colorGroups(p, d)]).toEqual([0, 1, 0]);
    expect(() => filterNodes(p, { kind: 'eq', key: 'undeclared', value: 1 })).toThrow();
  });
  test('typed equality does not coerce string, numeric and boolean values', () => { const p = buildProjection([1, '1', true].map((value, i) => ({ path: `${i}.md`, properties: { v: value } })), { ...d, columns: ['v'] }); expect([...filterNodes(p, { kind: 'eq', key: 'v', value: 1 })]).toEqual([1, 0, 0]); });
  test('LOD contraction retains sums, type counts, carriers and members', () => {
    const p = buildProjection(rows, d), a = aggregate(p, new Float32Array([0, 0, 2, 2, 4, 4]), filterNodes(p));
    expect([...a.counts]).toEqual([2, 1]);
    const g = contractGroups(p, filterNodes(p)); validateGroupProjection(g.projection);
    expect(g.projection.groupEdges.length).toBe(1); expect(g.projection.groupEdges[0]!.typeCounts).toEqual({ matches: 1, related: 1 });
    expect(g.projection.groupEdges[0]!.carriers.ids.length).toBe(2); expect(g.members.get('0')).toEqual([0, 2]);
  });
  test('precomputed projection rejects duplicate ids, dangling pairs, negative counts', () => {
    validateGroupProjection({ groups: [{ id: 'g', label: 'G', count: 4 }], groupEdges: [] });
    expect(() => validateGroupProjection({ groups: [{ id: 'g', label: 'G', count: -1 }], groupEdges: [] })).toThrow();
    expect(() => validateGroupProjection({ groups: [], groupEdges: [{ a: 'x', b: 'y', total: 0, typeCounts: {}, carriers: { kind: 'opaque', ids: [] } }] })).toThrow();
  });
  test('full synthetic fixture equals direct declared scan', () => {
    const facts = fixture(), p = buildProjection(facts, d);
    expect(facts.length).toBe(60600); expect(p.paths.length).toBe(16000); expect(p.source.length).toBe(44600); expect(p.unresolved).toBe(0);
    const literal = buildProjection(facts, { ...d, display: { reifiedAsNodes: true } }); expect(literal.paths.length).toBe(60600); expect(literal.source.length).toBe(89200);
  });
});
describe('unfiltered saved-layout group summaries', () => {
  function compareSummary(p: ReturnType<typeof buildProjection>, level: number) {
    const full = contractGroups(p, filterNodes(p), level);
    const historical = { ...full.projection, groupEdges: full.projection.groupEdges.map(e => ({ ...e, carriers: { kind: e.carriers.kind, ids: [] } })) };
    const summary = contractGroups(p, undefined, level).projection;
    expect(JSON.stringify(summary)).toBe(JSON.stringify(historical)); // Includes array, pair, and own-key order.
    validateGroupProjection(summary);
    return { summary, full };
  }
  test('preserves typed labels, lexical pair orientation, self-pairs, and details on the full path', () => {
    const notes: FactRow[] = Array.from({ length: 12 }, (_, i) => ({
      path: `"folder"/note-${i}.md`, properties: { id: `n${i}`, family: `Group ${String(i).padStart(2, '0')}` },
    }));
    notes[2]!.links = { 'links@1': [notes[10]!.path] };
    const carriers: FactRow[] = [
      { path: '!/first.md', properties: { subject_id: 'n2', object_id: 'n10', predicate: '__proto__' } },
      { path: '!/reverse.md', properties: { subject_id: 'n10', object_id: 'n2', predicate: 'constructor' } },
      { path: '!/self.md', properties: { subject_id: 'n2', object_id: 'n2', predicate: 'constructor' } },
      { path: '!/second.md', properties: { subject_id: 'n2', object_id: 'n10', predicate: '__proto__' } },
    ];
    const decl = { ...d, edges: [...d.edges, { kind: 'producer' as const, name: 'links', producer: 'links@1', type: '2' }] };
    const p = buildProjection([...notes, ...carriers], decl);
    const { summary, full } = compareSummary(p, 0);
    const expectedPair = { a: '10', b: '2', total: 4, typeCounts: JSON.parse('{"2":1,"__proto__":2,"constructor":1}'),
      directional: { aToB: { constructor: 1 }, bToA: JSON.parse('{"2":1,"__proto__":2}') }, carriers: { kind: 'note-path', ids: [] } };
    expect(JSON.stringify(summary.groupEdges[0])).toBe(JSON.stringify(expectedPair));
    expect(summary.groupEdges[1]).toMatchObject({ a: '2', b: '2', total: 1, directional: { aToB: { constructor: 1 }, bToA: {} } });
    expect(summary.groups[2]).toEqual({ id: '2', key: '"Group 02"', label: 'Group 02', count: 1 });
    expect(full.projection.groupEdges[0]!.carriers.ids).toEqual(['!/first.md', '!/reverse.md', '!/second.md']);
    expect(full.contributions.get(pairKey('10', '2'))).toEqual([
      { source: notes[2]!.path, target: notes[10]!.path, type: '__proto__', carrier: '!/first.md' },
      { source: notes[10]!.path, target: notes[2]!.path, type: 'constructor', carrier: '!/reverse.md' },
      { source: notes[2]!.path, target: notes[10]!.path, type: '__proto__', carrier: '!/second.md' },
      { source: notes[2]!.path, target: notes[10]!.path, type: '2', carrier: undefined },
    ]);
    expect(full.members.get('2')).toEqual([p.paths.indexOf(notes[2]!.path)]);
    const visible = filterNodes(p); visible[p.paths.indexOf(notes[10]!.path)] = 0;
    const filtered = contractGroups(p, visible);
    expect(filtered.projection.groupEdges.map(e => [e.a, e.b])).toEqual([['2', '2']]);
    expect(filtered.members.has('10')).toBe(false);
    expect(compareSummary(p, 1).summary.groups[0]!.label).toBe('"folder"');
    expect(compareSummary(p, 99).summary.groups).toEqual([{ id: '0', key: 'All notes', label: 'All notes', count: 12 }]);
  });
  test('matches empty, isolated, and seeded graph contractions across levels and representations', () => {
    for (const reifiedAsNodes of [false, true]) {
      const decl = { ...d, display: { reifiedAsNodes } };
      const typed = [undefined, null, false, 7, '7', ['a', 'b'], { key: 'value' }, '"quoted"'];
      const graphs = [[], [{ path: 'isolated.md', properties: {} }], ...[1, 17, 83, 0xabcdef].map(seed =>
        fixture(41, 307, seed).map((row, i) => ({ ...row, properties: { ...row.properties, family: typed[(seed + i) % typed.length] } })))];
      for (const facts of graphs) {
        const p = buildProjection(facts, decl);
        for (const level of [0, 1, 9]) compareSummary(p, level);
      }
    }
  });
});
describe('layout, grid and incremental generations', () => {
  test('cold ForceAtlas2 deterministic on same runtime', () => { const p = buildProjection(fixture(100, 300), d); const input = { count: p.paths.length, source: p.source, target: p.target, seed: 33 }; const options = { ...DEFAULT_LAYOUT, iterations: 12 }; expect(runLayout(input, options)).toEqual(runLayout(input, options)); });
  test('incremental attrs/deletes preserve positions, dirty relax pins untouched nodes', () => {
    const p = buildProjection(rows, d), pos = runLayout({ count: 3, source: p.source, target: p.target, seed: 1 }, { ...DEFAULT_LAYOUT, iterations: 10 });
    const updated = rows.map(r => ({ ...r, properties: { ...r.properties, label: 'new' } })); const q = buildProjection(updated, d);
    const inc = incrementalLayout(p, pos, q, 1, DEFAULT_LAYOUT); expect([...inc.movable!]).toEqual([0, 0, 0]); expect(inc.initial).toEqual(pos);
    const edited = rows.map(r => r.path === 'edges/m.md' ? { ...r, properties: { ...r.properties, object_id: 'one' } } : r);
    const next = buildProjection(edited, d), dirty = incrementalLayout(p, pos, next, 1, DEFAULT_LAYOUT);
    const relaxed = runLayout(dirty, DEFAULT_LAYOUT); expect(relaxed[4]).toBe(pos[4]); expect(relaxed[5]).toBe(pos[5]);
    const del = buildProjection(rows.filter(r => r.path !== 'edges/m.md'), d); expect(incrementalLayout(p, pos, del, 1, DEFAULT_LAYOUT).initial).toEqual(pos);
  });
  test('grid finds only nearby nodes', () => { const grid = new SpatialGrid(new Float32Array([0, 0, 1, 1, 20, 20]), 16); expect(grid.query(0, 0, 2)).toEqual([0, 1]); });
});

test('opaque producer carriers resolve only declared unique keys', () => {
  const declaration = { ...d, carrierResolvers: [{ kind: 'opaque', key: 'external' }] };
  const facts = [{ path: 'one.md', properties: { external: 'key:1' } }];
  expect(resolveCarrier(facts, declaration, 'opaque', 'key:1')).toBe('one.md');
  expect(resolveCarrier(facts, declaration, 'other', 'key:1')).toBeNull();
  expect(resolveCarrier([...facts, { path: 'two.md', properties: { external: 'key:1' } }], declaration, 'opaque', 'key:1')).toBeNull();
  const input = { schema: 'graph-projection-v0', producer: { name: 'synthetic', projection: 'example', asOf: '2026-11-10' }, groups: [{ id: 'a', label: 'Alpha', count: 1 }, { id: 'b', label: 'Beta', count: 2 }], groupEdges: [{ a: 'a', b: 'b', total: 3, typeCounts: { related: 3 }, directional: { aToB: { related: 1 }, bToA: { related: 2 } }, carriers: { kind: 'opaque', ids: ['key:1'] } }] };
  validateGroupProjection(input); expect(() => validateGroupProjection({ ...input, groupEdges: [{ ...input.groupEdges[0], total: 4 }] })).toThrow('total');
});
test('missing property and explicit null are different exact matches', () => {
  const p = buildProjection([{ path: 'a.md', properties: {} }, { path: 'b.md', properties: { nullable: null } }], { ...d, columns: ['nullable'] });
  expect([...filterNodes(p, { kind: 'eq', key: 'nullable', value: null })]).toEqual([0, 1]);
});

describe('independent review probes A–F', () => {
  test('A undeclared properties/producer maps do not invalidate keys or cold positions', async () => {
    const base = fixture(100, 300), edited = base.map((row, i) => i ? row : { ...row, properties: { ...row.properties, unrelated_timestamp: 'changed' }, links: { 'unused@1': ['nowhere.md'] } });
    const first = await generationKey(base, d, DEFAULT_LAYOUT, 'fa2@1'), second = await generationKey(edited, d, DEFAULT_LAYOUT, 'fa2@1');
    expect(first).toBe(second);
    const p = buildProjection(base, d), options = { ...DEFAULT_LAYOUT, iterations: 20 };
    expect(runLayout({ count: p.paths.length, source: p.source, target: p.target, seed: parseInt(first.slice(0, 8), 16) }, options)).toEqual(runLayout({ count: p.paths.length, source: p.source, target: p.target, seed: parseInt(second.slice(0, 8), 16) }, options));
    const changed = base.map((row, i) => i ? row : { ...row, properties: { ...row.properties, family: 'other' } });
    expect(await generationKey(changed, d, DEFAULT_LAYOUT, 'fa2@1')).not.toBe(first);
  });
  test('B declared link array order does not reseed a cold generation', async () => {
    const declaration = defaultDeclaration('p@1');
    const first = [{ path: 'a.md', properties: {}, links: { 'p@1': ['b.md', 'c.md'] } }, { path: 'b.md', properties: {} }, { path: 'c.md', properties: {} }];
    const second = [{ ...first[0]!, links: { 'p@1': ['c.md', 'b.md'] } }, first[1]!, first[2]!];
    expect(await generationKey(first, declaration, DEFAULT_LAYOUT, 'fa2@1')).toBe(await generationKey(second, declaration, DEFAULT_LAYOUT, 'fa2@1'));
    expect(buildProjection(first, declaration)).toEqual(buildProjection(second, declaration));
  });
  test('saved generation key misses preserve untouched positions and place new nodes', () => {
    const declaration = { ...d, edges: [] }, previous = buildProjection([{ path: 'a.md', properties: { id: 'a' } }, { path: 'b.md', properties: { id: 'b' } }], declaration);
    const saved = JSON.parse(JSON.stringify({ identities: previous.identities, positions: [10, 20, 30, 40], edgeKeys: edgeKeys(previous) }));
    const current = buildProjection([{ path: 'a.md', properties: { id: 'a' } }, { path: 'b.md', properties: { id: 'b' } }, { path: 'c.md', properties: { id: 'c' } }], declaration);
    const input = warmLayout(saved, current, 42, DEFAULT_LAYOUT), result = runLayout(input, { ...DEFAULT_LAYOUT, iterations: 10 });
    expect([...input.movable!]).toEqual([0, 0, 1]); expect([...result.slice(0, 4)]).toEqual([10, 20, 30, 40]); expect([...result]).toHaveLength(6); expect([...result].every(Number.isFinite)).toBe(true);
  });
  test('C constructor type is an own key, not an inherited directional count', () => {
    validateGroupProjection(JSON.parse('{"groups":[{"id":"a","label":"A","count":1},{"id":"b","label":"B","count":1}],"groupEdges":[{"a":"a","b":"b","total":1,"typeCounts":{"constructor":1},"directional":{"aToB":{"constructor":1},"bToA":{}},"carriers":{"kind":"k","ids":[]}}]}'));
    expect(true).toBe(true);
  });
  test('D duplicate identities quarantine every conflicting note; unrelated graph works', () => {
    const facts = [{ path: 'a.md', properties: { id: 'same' } }, { path: 'b.md', properties: { id: 'same' } }, { path: 'c.md', properties: { id: 'c', relation: 'd' } }, { path: 'd.md', properties: { id: 'd' } }];
    const p = buildProjection(facts, { ...d, edges: [{ name: 'inline', kind: 'inline', key: 'relation', type: 'related' }] });
    expect(p.quarantined).toEqual([{ path: 'a.md', id: 'same' }, { path: 'b.md', id: 'same' }]); expect(p.paths).toEqual(['c.md', 'd.md']); expect(p.source.length).toBe(1);
    const collision = buildProjection([{ path: 'a.md', properties: { id: 'b.md' } }, { path: 'b.md', properties: { id: 'other' } }], d); expect(collision.quarantined).toHaveLength(2);
  });
  test('E 16k groups / 44.6k pairs build only a bounded first page within 500ms', () => {
    const p = buildProjection(fixture(), { ...d, groups: [{ from: 'key', key: 'id' }] });
    const { projection } = contractGroups(p, new Uint8Array(p.paths.length).fill(1)), start = performance.now();
    const pages = groupPages(projection, 6), canvas = pages.canvas(0), groups = page(projection.groups, 0, 25), pairs = page(projection.groupEdges, 0, 25);
    expect(projection.groups).toHaveLength(16000); expect(projection.groupEdges.length).toBeGreaterThan(44000);
    expect(groups).toHaveLength(25); expect(pairs).toHaveLength(25); expect(canvas.groups).toHaveLength(6); expect(canvas.groupEdges.length).toBeLessThanOrEqual(21);
    expect(performance.now() - start).toBeLessThan(500);
    expect(page(projection.groups, 1, 25)[0]!.id).toBe(projection.groups[25]!.id);
  });
  test('F a literal folder beginning with a quote is never parsed as JSON', () => {
    const p = buildProjection([{ path: '"q/x.md', properties: {} }], { ...d, edges: [], groups: [{ from: 'folder', depth: 1 }] });
    expect(contractGroups(p, new Uint8Array([1])).projection.groups[0]!.label).toBe('"q');
    const quoted = buildProjection([{ path: '"valid"/x.md', properties: {} }], { ...d, edges: [], groups: [{ from: 'folder', depth: 1 }] });
    expect(contractGroups(quoted, new Uint8Array([1])).projection.groups[0]!.label).toBe('"valid"');
  });
  test('configurable aggregate limits reject only the explicitly configured envelope', () => {
    const projection = { groups: [{ id: 'a', label: 'A', count: 1 }], groupEdges: [{ a: 'a', b: 'a', total: 2, typeCounts: { t: 2 }, carriers: { kind: 'id', ids: ['1', '2'] } }] };
    validateGroupProjection(projection);
    expect(() => validateGroupProjection(projection, { groups: 0, pairs: 0, carriers: 1 })).toThrow('carrier limit');
    expect(() => validateGroupProjection({ ...projection, groups: [...projection.groups, { id: 'b', label: 'B', count: 1 }] }, { groups: 1, pairs: 0, carriers: 0 })).toThrow('group limit');
    expect(() => validateGroupProjection({ ...projection, groupEdges: [...projection.groupEdges, ...projection.groupEdges] }, { groups: 0, pairs: 1, carriers: 0 })).toThrow('pair limit');
  });
});

test('group canvas ranks largest first without mutating authority; every group remains reachable', () => {
  const groups = Array.from({ length: 20000 }, (_, i) => ({ id: String(i), label: `Group ${i}`, count: i % 93 + 1 }));
  const original = groups.map(g => g.id), projection = { groups, groupEdges: [] };
  const start = performance.now(), pages = groupPages(projection, 12), seen = new Set<string>();
  let last = Infinity;
  for (let page = 0; page < Math.ceil(groups.length / 12); page++) {
    const result = pages.canvas(page); expect(result.groups.length).toBeLessThanOrEqual(12);
    for (const g of result.groups) { expect(g.count).toBeLessThanOrEqual(last); last = g.count; seen.add(g.id); }
  }
  expect(seen.size).toBe(20000); expect(groups.map(g => g.id)).toEqual(original);
  expect(performance.now() - start).toBeLessThan(1000);
  const tied = [{ id: 'b', label: 'Beta', count: 5 }, { id: 'a', label: 'Alpha', count: 5 }];
  expect(groupPages({ groups: tied, groupEdges: [] }, 1).canvas(0).groups[0]?.id).toBe('a');
});

test('streaming edgeHashes and edgeHashSet match hashEdge(JSON.stringify) bit-for-bit across special chars', async () => {
  const { edgeHashes, edgeHashSet, hashEdge } = await import('../src/core/edge-hash');
  const d = {
    ...defaultDeclaration('p@1'),
    identity: [{ key: 'id' }],
    columns: ['id'],
    edges: [
      { name: 'rel', kind: 'reified' as const, sourceProperty: 's', targetProperty: 't', typeProperty: 'k' },
      { name: 'links', kind: 'producer' as const, producer: 'p@1', type: 'plain"\\link\n\t\u0000' },
    ],
  };
  const rows: FactRow[] = [
    { path: 'a.md', properties: { id: 'a"b\\c\n\u0001' }, links: { 'p@1': ['b.md'] } },
    { path: 'b.md', properties: { id: 'sur\ud800gate' }, links: {} },
    { path: 'c.md', properties: { id: 'c', s: 'a"b\\c\n\u0001', t: 'sur\ud800gate', k: 'typ\te"x' }, links: {} },
  ];
  const p = buildProjection(rows, d);
  const actual = edgeHashes(p);
  const expected = new Uint32Array(p.source.length * 2);
  for (let i = 0; i < p.source.length; i++) {
    const h = hashEdge(JSON.stringify([p.identities[p.source[i]!]!, p.identities[p.target[i]!]!, p.types[p.type[i]!]!, p.carrierPaths[p.carrier[i]!] ?? null]));
    expected[i * 2] = h[0]; expected[i * 2 + 1] = h[1];
  }
  expect(actual).toEqual(expected);
  const set = edgeHashSet(actual);
  for (let i = 0; i < actual.length; i += 2) expect(set.has(actual[i]!, actual[i + 1]!)).toBe(true);
  expect(set.has(0x12345678, 0x9abcdef0)).toBe(false);
});

test('canonicalRows matches canonical(declaredFacts) byte-for-byte across unsorted rows, links and nested values', async () => {
  const { canonicalRows, declaredFacts } = await import('../src/core/generation');
  const d = {
    ...defaultDeclaration('p@1'),
    identity: [{ key: 'id' }],
    columns: ['tag', 'meta'],
    edges: [
      { name: 'links', kind: 'producer' as const, producer: 'p@1', type: 'link' },
      { name: 'inline', kind: 'inline' as const, key: 'ref', type: 'ref' },
    ],
  };
  const rows: FactRow[] = [
    { path: 'z.md', properties: { id: 'z', tag: null, meta: { b: 2, a: [1, true, 'x'] }, extra: 'ignored' }, links: { 'p@1': ['b.md', 'a.md'] } },
    { path: 'a.md', properties: { id: 'a', ref: ['z'] }, links: {} },
    { path: 'm.md', properties: { id: 'm', tag: 'one\n"two"' }, links: { 'p@1': ['z.md'] } },
  ];
  expect(canonicalRows(rows, d)).toBe(canonical(declaredFacts(rows, d)));
});

test('contractGroups preserves lexical pair ordering and directionality when group indices cross digit widths', () => {
  const d = { ...defaultDeclaration('p@1'), columns: ['g'], groups: [{ from: 'key' as const, key: 'g' }] };
  // 12 groups produce string IDs "0".."11": numerically 2 < 10, lexically "10" < "2".
  const rows: FactRow[] = Array.from({ length: 12 }, (_, i) => ({
    path: `n${String(i).padStart(2, '0')}.md`,
    properties: { g: `g${String(i).padStart(2, '0')}` },
    links: (i === 2 ? { 'p@1': ['n10.md'] } : {}) as Record<string, string[]>,
  }));
  const p = buildProjection(rows, d);
  const full = contractGroups(p, new Uint8Array(p.paths.length).fill(1), 0, true);
  const summary = contractGroups(p, new Uint8Array(p.paths.length).fill(1), 0, false);
  expect(full.projection.groupEdges).toHaveLength(1);
  const e = full.projection.groupEdges[0]!;
  expect([e.a, e.b]).toEqual(['10', '2']);
  expect(e.directional).toEqual({ aToB: {}, bToA: { link: 1 } });
  expect(summary.projection.groupEdges[0]).toEqual(e);
  expect(summary.contributions).toBeUndefined();
  expect(summary.members).toBeUndefined();
});

describe('buildProjection binary-search identity/path collision boundaries', () => {
  const inlineDecl = (): GraphDeclaration => ({
    ...defaultDeclaration('p@1'),
    identity: [{ key: 'id' }],
    edges: [{ name: 'ref', kind: 'inline', key: 'ref', type: 'ref' }],
  });

  test('empty input, single-row input, self-path identity, and out-of-range/unmatched IDs are never falsely quarantined', () => {
    const decl = inlineDecl();
    const empty = buildProjection([], decl);
    expect(empty.paths).toEqual([]);
    expect(empty.identities).toEqual([]);
    expect(empty.quarantined).toEqual([]);
    expect(empty.source.length).toBe(0);
    expect(empty.unresolved).toBe(0);
    expect(Object.keys(empty.dropped!)).toEqual([]);

    const singleCustom = buildProjection([{ path: 'm.md', properties: { id: 'a' } }], decl);
    expect(singleCustom.paths).toEqual(['m.md']);
    expect(singleCustom.identities).toEqual(['a']);
    expect(singleCustom.quarantined).toEqual([]);

    const singleSelf = buildProjection([{ path: 'm.md', properties: { id: 'm.md' } }], decl);
    expect(singleSelf.paths).toEqual(['m.md']);
    expect(singleSelf.identities).toEqual(['m.md']);
    expect(singleSelf.quarantined).toEqual([]);

    // Unsorted input covering < minPath, > maxPath, interior non-path ID, and self-path ID.
    const multi = buildProjection([
      { path: 'y/four.md', properties: { id: 'z/after.md', ref: 'a/before.md' } },
      { path: 'm/two.md', properties: { id: 'm/two.md' } },
      { path: 'b/one.md', properties: { id: 'a/before.md', ref: 'm/two.md' } },
      { path: 'm/three.md', properties: { id: 'm/missing.md' } },
    ], decl);
    expect(multi.quarantined).toEqual([]);
    expect(multi.paths).toEqual(['b/one.md', 'm/three.md', 'm/two.md', 'y/four.md']);
    expect(multi.identities).toEqual(['a/before.md', 'm/missing.md', 'm/two.md', 'z/after.md']);
    expect(multi.source.length).toBe(2);
    expect(multi.unresolved).toBe(0);
  });

  test('declared identity matching minPath or maxPath quarantines both rows regardless of input order', () => {
    const decl = inlineDecl();
    const minHit = buildProjection([
      { path: 'z/last.md', properties: { id: 'a/first.md' } },
      { path: 'm/mid.md', properties: { id: 'mid' } },
      { path: 'a/first.md', properties: { id: 'first' } },
    ], decl);
    expect(minHit.quarantined).toEqual([
      { path: 'a/first.md', id: 'first' },
      { path: 'z/last.md', id: 'a/first.md' },
    ]);
    expect(minHit.paths).toEqual(['m/mid.md']);
    expect(minHit.identities).toEqual(['mid']);

    const maxHit = buildProjection([
      { path: 'z/last.md', properties: { id: 'last' } },
      { path: 'a/first.md', properties: { id: 'z/last.md' } },
      { path: 'm/mid.md', properties: { id: 'mid' } },
    ], decl);
    expect(maxHit.quarantined).toEqual([
      { path: 'a/first.md', id: 'z/last.md' },
      { path: 'z/last.md', id: 'last' },
    ]);
    expect(maxHit.paths).toEqual(['m/mid.md']);
    expect(maxHit.identities).toEqual(['mid']);

    // Self-path identity on one row still collides when a second row claims that same path as its ID.
    const selfVsOther = buildProjection([
      { path: 'a.md', properties: { id: 'a.md' } },
      { path: 'b.md', properties: { id: 'a.md' } },
      { path: 'c.md', properties: { id: 'c' } },
    ], decl);
    expect(selfVsOther.quarantined).toEqual([
      { path: 'a.md', id: 'a.md' },
      { path: 'b.md', id: 'a.md' },
    ]);
    expect(selfVsOther.paths).toEqual(['c.md']);
  });

  test('interior path collision quarantines both rows and tallies all excluded edges', () => {
    const decl: GraphDeclaration = {
      ...defaultDeclaration('p@1'),
      identity: [{ key: 'id' }],
      edges: [
        { name: 'rel', kind: 'reified', sourceProperty: 's', targetProperty: 't', type: 'rel' },
        { name: 'see', kind: 'inline', key: 'see', type: 'see' },
        { name: 'links', kind: 'producer', producer: 'p@1', type: 'link' },
      ],
    };
    const p = buildProjection([
      { path: 'e.md', properties: { id: 'e' } },
      { path: 'c.md', properties: { id: 'mid-id', s: 'a', t: 'e', see: ['a', 'e'] }, links: { 'p@1': ['a.md', 'e.md'] } },
      { path: 'a.md', properties: { id: 'a', see: ['c.md', 'mid-id'] }, links: { 'p@1': ['c.md', 'e.md'] } },
      { path: 'd.md', properties: { id: 'd' } },
      { path: 'b.md', properties: { id: 'c.md', see: 'e.md' }, links: { 'p@1': ['e.md'] } },
    ], decl);
    expect(p.quarantined).toEqual([
      { path: 'b.md', id: 'c.md' },
      { path: 'c.md', id: 'mid-id' },
    ]);
    expect(p.paths).toEqual(['a.md', 'd.md', 'e.md']);
    expect(p.dropped!.rel).toEqual({ drawn: 0, missing: 0, excluded: 1, lines: 0 });
    expect(p.dropped!.see).toEqual({ drawn: 0, missing: 0, excluded: 5, lines: 0 });
    expect(p.dropped!.links).toEqual({ drawn: 1, missing: 0, excluded: 4, lines: 0 });
    expect(p.unresolved).toBe(3);
    expect(p.missed).toEqual([]);
    expect(p.source.length).toBe(1);
  });

  test('duplicate paths are rejected in both sorted and unsorted inputs', () => {
    const decl = inlineDecl();
    expect(() => buildProjection([
      { path: 'a.md', properties: { id: '1' } },
      { path: 'a.md', properties: { id: '2' } },
    ], decl)).toThrow('Duplicate path: a.md');
    expect(() => buildProjection([
      { path: 'b.md', properties: { id: '1' } },
      { path: 'a.md', properties: { id: '2' } },
      { path: 'b.md', properties: { id: '3' } },
    ], decl)).toThrow('Duplicate path: b.md');
  });
});

describe('lazy carriers Set and miss() precedence', () => {
  test('unresolved edges to carrier path and declared ID tally as lines under reifiedAsNodes: false and resolve/differ under true', () => {
    const baseDecl: GraphDeclaration = {
      ...defaultDeclaration('p@1'),
      identity: [{ key: 'id' }],
      edges: [
        { name: 'rel', kind: 'reified', sourceProperty: 's', targetProperty: 't', type: 'rel' },
        { name: 'see', kind: 'inline', key: 'see', type: 'see' },
        { name: 'links', kind: 'producer', producer: 'p@1', type: 'link' },
      ],
    };
    const input: FactRow[] = [
      { path: 'a.md', properties: { id: 'a', see: ['edges/r1.md', 'rel-1', 'ghost-inline'] }, links: { 'p@1': ['edges/r1.md', 'rel-1', 'ghost.md'] } },
      { path: 'b.md', properties: { id: 'b' } },
      { path: 'edges/r1.md', properties: { id: 'rel-1', s: 'a', t: 'b', see: 'b' }, links: { 'p@1': ['b.md'] } },
      { path: 'edges/meta.md', properties: { id: 'meta-1', s: 'rel-1', t: 'edges/r1.md' } },
    ];

    const asLines = buildProjection(input, { ...baseDecl, display: { reifiedAsNodes: false } });
    expect(asLines.paths).toEqual(['a.md', 'b.md']);
    expect(asLines.source.length).toBe(1);
    expect(asLines.unresolved).toBe(7);
    expect(asLines.dropped!.rel).toEqual({ drawn: 1, missing: 0, excluded: 0, lines: 1 });
    expect(asLines.dropped!.see).toEqual({ drawn: 0, missing: 1, excluded: 0, lines: 3 });
    expect(asLines.dropped!.links).toEqual({ drawn: 0, missing: 1, excluded: 0, lines: 3 });
    expect(asLines.missed).toEqual([
      ['see', 'a.md', 'ghost-inline'],
      ['links', 'a.md', 'ghost.md'],
    ]);

    const asNodes = buildProjection(input, { ...baseDecl, display: { reifiedAsNodes: true } });
    expect(asNodes.paths).toEqual(['a.md', 'b.md', 'edges/meta.md', 'edges/r1.md']);
    expect(asNodes.source.length).toBe(9);
    expect(asNodes.unresolved).toBe(3);
    expect(asNodes.dropped!.rel).toEqual({ drawn: 2, missing: 0, excluded: 0, lines: 0 });
    expect(asNodes.dropped!.see).toEqual({ drawn: 3, missing: 1, excluded: 0, lines: 0 });
    // Producer links index node paths only; under reifiedAsNodes: true, declared carrier ID is not added to carriers, so 'rel-1' is missing rather than lines.
    expect(asNodes.dropped!.links).toEqual({ drawn: 2, missing: 2, excluded: 0, lines: 0 });
    expect(asNodes.missed).toEqual([
      ['see', 'a.md', 'ghost-inline'],
      ['links', 'a.md', 'ghost.md'],
      ['links', 'a.md', 'rel-1'],
    ]);
  });

  test('miss() prioritizes gone (quarantined) over carriers, and carriers over missing', () => {
    const decl: GraphDeclaration = {
      ...defaultDeclaration('p@1'),
      identity: [{ key: 'id' }],
      display: { reifiedAsNodes: false },
      edges: [
        { name: 'rel', kind: 'reified', sourceProperty: 's', targetProperty: 't', type: 'rel' },
        { name: 'see', kind: 'inline', key: 'see', type: 'see' },
      ],
    };
    const p = buildProjection([
      { path: 'a.md', properties: { id: 'a', see: ['dup', 'r1', 'edges/r1.md', 'nowhere'] } },
      { path: 'b.md', properties: { id: 'b' } },
      { path: 'd1.md', properties: { id: 'dup' } },
      { path: 'd2.md', properties: { id: 'dup' } },
      { path: 'edges/r1.md', properties: { id: 'r1', s: 'a', t: 'b' } },
      { path: 'edges/gone-and-carrier.md', properties: { id: 'gc', s: 'dup', t: 'r1' } },
      { path: 'edges/carrier-and-missing.md', properties: { id: 'cm', s: 'nowhere', t: 'edges/r1.md' } },
      { path: 'edges/gone-and-missing.md', properties: { id: 'gm', s: 'd1.md', t: 'nowhere' } },
      { path: 'edges/only-missing.md', properties: { id: 'om', s: 'a', t: 'nowhere' } },
    ], decl);
    expect(p.quarantined).toEqual([
      { path: 'd1.md', id: 'dup' },
      { path: 'd2.md', id: 'dup' },
    ]);
    expect(p.dropped!.rel).toEqual({ drawn: 1, missing: 1, excluded: 2, lines: 1 });
    expect(p.dropped!.see).toEqual({ drawn: 0, missing: 1, excluded: 1, lines: 2 });
    expect(p.unresolved).toBe(8);
    expect(p.missed).toEqual([
      ['see', 'a.md', 'nowhere'],
      ['rel', 'edges/only-missing.md', 'nowhere'],
    ]);
    expect(p.ruleNotes).toEqual({ rel: 5 });
  });
});

describe('hoisted emitPair/emitRef and edgeStats across multi-rule declarations', () => {
  test('mixes reified (single/array, tint, typeProperty), inline (single/array), and unsorted producer rules with exact stats and order', () => {
    const decl: GraphDeclaration = {
      ...defaultDeclaration('p@1'),
      identity: [{ key: 'id' }],
      display: { reifiedAsNodes: false },
      edges: [
        { name: 'tinted_rel', kind: 'reified', sourceProperty: 'src', targetProperty: 'dst', typeProperty: 'kind', type: 'fallback-kind', highlight: 'tint' },
        { name: 'plain_rel', kind: 'reified', sourceProperty: 'from', targetProperty: 'to', type: 'plain-type' },
        { name: 'unused_reified', kind: 'reified', sourceProperty: 'u_s', targetProperty: 'u_t', type: 'unused' },
        { name: 'inline_rel', kind: 'inline', key: 'refs', type: 'inline-edge' },
        { name: 'unused_inline', kind: 'inline', key: 'never_present', type: 'unused-inline' },
        { name: 'prod_links', kind: 'producer', producer: 'p@1', type: 'wiki-link' },
        { name: 'unused_prod', kind: 'producer', producer: 'other@1', type: 'unused-prod' },
      ],
    };
    const unsortedLinks = ['c.md', 'b.md', 'missing.md'];
    const input: FactRow[] = [
      { path: 'a.md', properties: { id: 'a', refs: 'b' }, links: { 'p@1': unsortedLinks } },
      { path: 'b.md', properties: { id: 'b', refs: ['c', 'r-single', 'missing-inline'] }, links: { 'p@1': ['a.md'] } },
      { path: 'c.md', properties: { id: 'c' } },
      { path: 'r1.md', properties: { id: 'r-single', src: 'a', dst: 'b', kind: 'custom-single', refs: 'a' } },
      { path: 'r2.md', properties: { id: 'r-multi', src: ['a', 'b'], dst: ['c', 'missing-dst'], kind: ['custom-arr', 'ignored-second'] } },
      { path: 'r3.md', properties: { id: 'r-plain', from: 'b', to: 'a' } },
      { path: 'r4.md', properties: { id: 'r-dual', src: 'c', dst: 'a', from: 'c', to: 'b' } },
    ];
    const p = buildProjection(input, decl);

    // Input producer links must not be mutated in place.
    expect(unsortedLinks).toEqual(['c.md', 'b.md', 'missing.md']);

    // Rules with 0 events are omitted from dropped.
    expect(Object.keys(p.dropped!).sort()).toEqual(['inline_rel', 'plain_rel', 'prod_links', 'tinted_rel']);
    expect(p.dropped!.tinted_rel).toEqual({ drawn: 4, missing: 2, excluded: 0, lines: 0 });
    expect(p.dropped!.plain_rel).toEqual({ drawn: 2, missing: 0, excluded: 0, lines: 0 });
    expect(p.dropped!.inline_rel).toEqual({ drawn: 2, missing: 1, excluded: 0, lines: 2 });
    expect(p.dropped!.prod_links).toEqual({ drawn: 3, missing: 1, excluded: 0, lines: 0 });
    expect(p.unresolved).toBe(5);
    expect(p.ruleNotes).toEqual({ tinted_rel: 3, plain_rel: 1 });
    expect(p.tint).toEqual(new Uint8Array([0, 0, 0, 0, 0, 1, 1, 1, 0, 1, 0]));

    const edges = Array.from(p.source, (s, i) => [
      p.paths[s]!,
      p.paths[p.target[i]!]!,
      p.types[p.type[i]!]!,
      p.carrier[i] === NONE ? null : p.carrierPaths[p.carrier[i]!]!,
      p.tint![i]!,
      p.rule![i]!,
    ]);
    expect(edges).toEqual([
      ['a.md', 'b.md', 'inline-edge', null, 0, 3],
      ['a.md', 'b.md', 'wiki-link', null, 0, 5],
      ['a.md', 'c.md', 'wiki-link', null, 0, 5],
      ['b.md', 'c.md', 'inline-edge', null, 0, 3],
      ['b.md', 'a.md', 'wiki-link', null, 0, 5],
      ['a.md', 'b.md', 'custom-single', 'r1.md', 1, 0],
      ['a.md', 'c.md', 'custom-arr', 'r2.md', 1, 0],
      ['b.md', 'c.md', 'custom-arr', 'r2.md', 1, 0],
      ['b.md', 'a.md', 'plain-type', 'r3.md', 0, 1],
      ['c.md', 'a.md', 'fallback-kind', 'r4.md', 1, 0],
      ['c.md', 'b.md', 'plain-type', 'r4.md', 0, 1],
    ]);

    // Deterministic regardless of input row order or link order.
    const reordered = [...input].reverse().map(row => row.path === 'a.md' ? { ...row, links: { 'p@1': ['missing.md', 'c.md', 'b.md'] } } : row);
    expect(buildProjection(reordered, decl)).toEqual(p);

    // Without any highlighted rule, tint column is omitted.
    const noTintDecl: GraphDeclaration = {
      ...decl,
      edges: decl.edges.map(e => e.kind === 'reified' ? { ...e, highlight: undefined } : e),
    };
    expect(buildProjection(input, noTintDecl).tint).toBeUndefined();

    // With quarantined rows present, excluded counts accumulate per rule alongside drawn/missing/lines.
    const withQuarantine = buildProjection([
      ...input.map(row => row.path === 'a.md' ? { ...row, properties: { ...row.properties, refs: ['b', 'dup'] } } : row),
      { path: 'q1.md', properties: { id: 'dup', refs: 'a' }, links: { 'p@1': ['b.md'] } },
      { path: 'q2.md', properties: { id: 'dup', from: 'a', to: 'b' } },
      { path: 'r5.md', properties: { id: 'r-ex', src: 'dup', dst: 'a' } },
    ], decl);
    expect(withQuarantine.dropped!.tinted_rel).toEqual({ drawn: 4, missing: 2, excluded: 1, lines: 0 });
    expect(withQuarantine.dropped!.plain_rel).toEqual({ drawn: 2, missing: 0, excluded: 1, lines: 0 });
    expect(withQuarantine.dropped!.inline_rel).toEqual({ drawn: 2, missing: 1, excluded: 2, lines: 2 });
    expect(withQuarantine.dropped!.prod_links).toEqual({ drawn: 3, missing: 1, excluded: 1, lines: 0 });
    expect(Object.hasOwn(withQuarantine.dropped!, 'unused_reified')).toBe(false);
  });
});
