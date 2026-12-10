import { test, expect, beforeAll, afterAll } from 'bun:test';
import { connectionGroups, navigatorSections, filterConnections, entryTitle, ConnectionCard, NAV_DEBOUNCE_MS, type CardHost, reach, neighbourhood, NavHistory, dockCard, sheetCard, DOCK_ROOM, SHEET_WIDTH } from '../src/connection-card';
import { incidentEdges, reverseHierarchy } from '../src/render-data';
import { buildProjection } from '../src/core/projection';
import { validateDeclaration, type GraphDeclaration } from '../src/core/declaration';
import { renderProjection } from '../src/render-projection';

// Synthetic graph. Types: 0 'cites', 1 'part of'. Node 9 is a relationship-note dot owned by row 0
// (carrierNodes[9] = 1 = carrier row 0 + 1); its far endpoint 10 is a direct connection of 0.
const NONE = 0xffffffff;
const rows: [number, number, number, number][] = [
  [0, 1, 0, NONE], [0, 2, 0, NONE], [3, 0, 1, NONE], [0, 4, 1, NONE], [0, 1, 1, NONE], [1, 5, 0, NONE], [5, 6, 0, NONE], [2, 1, 0, NONE],
  [0, 9, 0, 0], [9, 10, 0, 0], [7, 7, 0, NONE], [4, 8, 0, NONE],
];
const n = 11;
function graph() {
  const p = { nodeCount: n, source: Uint32Array.from(rows, r => r[0]), target: Uint32Array.from(rows, r => r[1]), type: Uint32Array.from(rows, r => r[2]), types: ['cites', 'part of'], carrier: Uint32Array.from(rows, r => r[3]), carrierNodes: new Uint32Array(n) };
  p.carrierNodes[9] = 1;
  const inc = incidentEdges(p), degree = (i: number) => inc.offsets[i + 1]! - inc.offsets[i]!;
  return { p, inc, degree, order: (a: number, b: number) => degree(b) - degree(a) || a - b, all: new Uint8Array(n).fill(1), on: () => true };
}

test('connections group by type and direction; groups largest first, then type, outgoing first; rows by degree then name', () => {
  const g = graph(), { groups, direct } = connectionGroups(0, g.inc, g.p, g.on, g.all, g.order);
  expect(groups.map(x => [x.type, x.out, x.nodes])).toEqual([
    // 1 has degree 4 and 2 degree 2; the dot 9 is transparent, listing its far endpoint 10.
    ['cites', true, [1, 2, 10]],
    ['part of', true, [1, 4]],
    ['part of', false, [3]],
  ]);
  // Distinct notes: 1 appears in two groups but counts once; the dot itself is not a row.
  expect(direct).toBe(5);
  // Hidden types and filtered notes leave the list; a hidden or missing focus has none.
  const typed = connectionGroups(0, g.inc, g.p, e => g.p.type[e] === 0, g.all, g.order);
  expect(typed.groups.map(x => x.type)).toEqual(['cites']);
  const vis = g.all.slice(); vis[1] = 0; vis[10] = 0;
  const filtered = connectionGroups(0, g.inc, g.p, g.on, vis, g.order);
  expect(filtered.groups.map(x => [x.type, x.out, x.nodes])).toEqual([['cites', true, [2]], ['part of', true, [4]], ['part of', false, [3]]]); expect(filtered.direct).toBe(3);
  expect(connectionGroups(-1, g.inc, g.p, g.on, g.all, g.order)).toEqual({ groups: [], direct: 0 });
  vis[0] = 0; expect(connectionGroups(0, g.inc, g.p, g.on, vis, g.order).direct).toBe(0);
  // Self-loops never list the focus.
  expect(connectionGroups(7, g.inc, g.p, g.on, g.all, g.order)).toEqual({ groups: [], direct: 0 });
  // Ties sort by the supplied comparator (here: names), deterministically.
  const names = ['z', 'b', 'a', 'c', 'd', '', '', '', '', '', 'e'], byName = (a: number, b: number) => names[a]!.localeCompare(names[b]!);
  expect(connectionGroups(0, g.inc, g.p, g.on, g.all, byName).groups[0]!.nodes).toEqual([2, 1, 10]);
});

function carrierFixture(sources: number[], targets: number[]) {
  const dot = 3, links = [...sources.map(n => [n, dot]), ...targets.map(n => [dot, n])];
  const p = { nodeCount: 4, source: Uint32Array.from(links, e => e[0]!), target: Uint32Array.from(links, e => e[1]!),
    type: new Uint32Array(links.length), types: ['relates'], carrier: new Uint32Array(links.length), carrierNodes: Uint32Array.of(0, 0, 0, 1) };
  return { p, inc: incidentEdges(p), visible: Uint8Array.of(1, 1, 1, 1) };
}

test('card final review: a real shared carrier keeps each declaring rule and counts its neighbour once', () => {
  const d: GraphDeclaration = { version: 2, identity: [{ key: 'item' }], groups: [], colors: [], columns: [], display: { reifiedAsNodes: true }, edges: [
    { kind: 'reified', name: 'cites', sourceProperty: 'citing', targetProperty: 'cited' },
    { kind: 'reified', name: 'supports', sourceProperty: 'supporting', targetProperty: 'supported' },
  ] };
  validateDeclaration(d);
  const card = (supported: string, supporting = 'A') => {
    const rows = ['A', 'B', 'C', 'D'].map(item => ({ path: item + '.md', properties: { item } }));
    const raw = buildProjection([...rows, { path: 'R.md', properties: { item: 'R', citing: 'A', cited: 'B', supporting, supported } }], d);
    const p = renderProjection(raw, d), visible = new Uint8Array(p.nodeCount).fill(1);
    expect(p.rule).toBe(raw.rule);
    expect(renderProjection(raw, { ...d, edges: d.edges.slice(0, 1) })).not.toHaveProperty('rule');
    expect(renderProjection(raw, { ...d, display: { reifiedAsNodes: false } })).not.toHaveProperty('rule');
    return connectionGroups(raw.paths.indexOf('A.md'), incidentEdges(p), p, () => true, visible, (a, b) => a - b);
  };
  expect(card('B')).toEqual({ direct: 1, groups: [{ type: 'cites', out: true, nodes: [1] }, { type: 'supports', out: true, nodes: [1] }] });
  expect(card('C').groups).toEqual([{ type: 'cites', out: true, nodes: [1] }, { type: 'supports', out: true, nodes: [2] }]);
  // Distinct rules can intentionally share a display type. Neither name nor type identifies the paired leg.
  for (const edge of d.edges) if (edge.kind === 'reified') edge.type = 'link';
  expect(card('D', 'C')).toEqual({ direct: 1, groups: [{ type: 'link', out: true, nodes: [1] }] });
});

test('card second review: carrier crossings exclude co-sources with and without the target visible', () => {
  const { p, inc, visible } = carrierFixture([0, 2], [1]);
  const card = (n: number) => connectionGroups(n, inc, p, () => true, visible, (a, b) => a - b);
  expect(card(0).groups).toEqual([{ type: 'relates', out: true, nodes: [1] }]);
  expect(card(1).groups).toEqual([{ type: 'relates', out: false, nodes: [0, 2] }]);
  visible[1] = 0; expect(card(0)).toEqual({ direct: 0, groups: [], hidden: true });
});

test('card second review: proving a hidden repeated self-relationship empty inspects linear incident rows', () => {
  const { p, inc, visible } = carrierFixture(Array(128).fill(0), [0]);
  let inspected = 0;
  const edges = new Proxy(inc.edges, { get(target, key) { if (typeof key === 'string' && /^\d+$/.test(key)) inspected++; return Reflect.get(target, key, target); } });
  expect(connectionGroups(0, { ...inc, edges }, p, () => false, visible, (a, b) => a - b)).toEqual({ groups: [], direct: 0 });
  // Visible pass + unfiltered pass over the anchor, and at most one carrier scan per direction.
  expect(inspected).toBeLessThanOrEqual(4 * p.source.length);
});

test('show only connections: focus plus direct connections, 2-hop adds neighbours of neighbours, dots kept', () => {
  const g = graph(), one = reach(0, g.inc, g.p, g.on, g.all, 1), two = reach(0, g.inc, g.p, g.on, g.all, 2);
  expect([...one.nodes].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 9, 10]);
  expect([one.direct, one.second, one.truncated]).toEqual([5, 0, false]);
  expect([...two.nodes].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 8, 9, 10]);
  expect([two.direct, two.second, two.truncated]).toEqual([5, 2, false]);
  // The host filter bounds the set; the 2-hop scan reports truncation instead of silently stopping.
  const vis = g.all.slice(); vis[4] = 0;
  expect([...reach(0, g.inc, g.p, g.on, vis, 2).nodes]).not.toContain(4);
  expect([...reach(0, g.inc, g.p, g.on, vis, 2).nodes]).not.toContain(8);
  expect(reach(0, g.inc, g.p, g.on, g.all, 2, 0).truncated).toBe(true);
  expect(reach(0, g.inc, g.p, g.on, new Uint8Array(n), 2).nodes.size).toBe(0);
});

test('navigation history: back, forward, a new visit drops the forward branch, repeats collapse, bounded', () => {
  const h = new NavHistory(4);
  for (const v of [1, 2, 3]) h.visit(v);
  expect(h.go(-1)).toBe(2); expect(h.go(-1)).toBe(1); expect(h.go(-1)).toBeUndefined(); expect(h.at).toBe(0);
  expect(h.go(1)).toBe(2); h.visit(7); expect(h.items).toEqual([1, 2, 7]); expect(h.go(1)).toBeUndefined();
  h.visit(7); expect(h.items).toEqual([1, 2, 7]);
  for (const v of [8, 9, 10]) h.visit(v);
  expect(h.items).toEqual([7, 8, 9, 10]); expect(h.at).toBe(3);
  h.clear(); expect(h.go(-1)).toBeUndefined(); expect(h.items).toEqual([]);
});

test('the card docks to the top-right edge (no note position involved); narrow views get a bottom sheet', () => {
  expect(dockCard(800, 600, 320, 200)).toEqual([472, 8, 320, 200]);
  // Wider than the view: pinned to the left margin, never off screen.
  expect(dockCard(600, 400, 700, 200, 8, 0, 'side')).toEqual([8, 8, 700, 200]);
  expect(dockCard(SHEET_WIDTH - 1, 600, 300, 240)).toEqual([0, 360, SHEET_WIDTH - 1, 240]);  // An open tools panel over the right 368 px: the card docks left of it, or becomes a sheet across what is left.
  expect(dockCard(800, 600, 320, 200, 8, 368)).toEqual([0, 400, 432, 200]); expect(sheetCard(800, 368)).toBe(true);
  expect(sheetCard(950, 368, 'side')).toBe(true); expect(sheetCard(1600, 368, 'side')).toBe(false);
  expect(sheetCard(950, 0, 'sheet')).toBe(true); expect(sheetCard(700, 0, 'side')).toBe(false);
  expect(sheetCard(800, 800 - DOCK_ROOM + 1)).toBe(true); expect(dockCard(800, 600, 320, 200, 8, 500)).toEqual([0, 400, 300, 200]);
});

test('history pruning preserves the current stop and both branches while dropping unavailable indices', () => {
  const h = new NavHistory(); for (const n of [0, 1, 2, 3, 4]) h.visit(n);
  h.go(-2); h.retain(n => n !== 1 && n !== 3);
  expect(h.items).toEqual([0, 2, 4]); expect(h.at).toBe(1); expect(h.go(-1)).toBe(0); expect(h.go(2)).toBe(4);
  h.retain(() => false); expect(h.items).toEqual([]); expect(h.at).toBe(-1);
});


test('navigator deduplicates notes across relationships and preserves declared group keys, not guessed names', () => {
  const host = { name: (n: number) => `ID-${n}`, title: (n: number) => n === 1 ? '<b>Recovery checks</b>' : '', group: (n: number) => ({ key: n % 2, label: 'Same label' }) };
  const grouped = navigatorSections([
    { type: 'supports', out: true, nodes: [1, 2, 3] },
    { type: 'supports', out: false, nodes: [1] },
    { type: 'related', out: true, nodes: [1, 4] },
  ], host), title = (e: Parameters<typeof entryTitle>[0]) => entryTitle(e, host);
  expect(grouped.map(g => [g.key, g.entries.length])).toEqual([[0, 2], [1, 2]]);
  const row = grouped[1]!.entries[0]!;
  expect(title(row)).toBe('<b>Recovery checks</b>'); expect(row.name).toBe('ID-1'); expect(row.label).toBe('Same label');
  expect(row.relations).toEqual(['→ supports', '← supports', '→ related']);
  expect(title(grouped[0]!.entries[0]!)).toBe('ID-2');
  expect(filterConnections(grouped, 'same RECOVERY id-1 related', title).map(r => r.node)).toEqual([1]);
  expect(filterConnections(grouped, 'no match', title)).toEqual([]);
  expect(filterConnections(grouped, '   ', title).length).toBe(4);
});

test('navigator fallback, bounded title and hub filtering fetch each title once, and only when searched', () => {
  let lookups = 0;
  const host = { name: (n: number) => `ID-${n}`, title: (n: number) => { lookups++; return n === 1 ? 'x'.repeat(400) : n % 2 ? 'Access review' : 'Recovery check'; } };
  const sections = navigatorSections([{ type: 'maps', out: true, nodes: Array.from({ length: 221 }, (_, i) => i + 1) }], host);
  const title = (e: Parameters<typeof entryTitle>[0]) => entryTitle(e, host);
  expect(lookups).toBe(0);
  expect(sections[0]!.label).toBe('Ungrouped'); expect(title(sections[0]!.entries[0]!).length).toBe(256);
  expect(filterConnections(sections, 'recovery', title).length).toBe(110);
  expect(filterConnections(sections, 'ID-221', title).map(r => r.node)).toEqual([221]);
  expect(lookups).toBe(221);
});

/** Just enough DOM for the card: no layout, no native events beyond the handler properties it sets. */
class El {
  children: El[] = []; parent: El | null = null; attrs: Record<string, string> = {}; style: Record<string, string> = {}; dataset: Record<string, string> = {};
  open = false; hidden = false; disabled = false; className = ''; id = ''; title = ''; value = ''; type = ''; placeholder = ''; maxLength = 0; scrollTop = 0; text = '';
  onclick?: (e: any) => void; oninput?: () => void; onfocus?: () => void; onblur?: () => void; onmouseenter?: () => void; onmouseleave?: () => void;
  static active: El | null = null;
  constructor(readonly tagName: string) {}
  get textContent(): string { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(v: string) { this.children = []; this.text = v; }
  appendChild(c: El) { c.parent = this; this.children.push(c); return c; }
  append(...cs: El[]) { cs.forEach(c => this.appendChild(c)); }
  createEl(tag: string, options: any = {}) { const c = this.appendChild(new El(tag)); c.className = options.cls ?? ''; c.textContent = options.text ?? ''; for (const [k, v] of Object.entries(options.attr ?? {})) c.setAttribute(k, String(v)); return c; }
  createSpan(options?: any) { return this.createEl('span', options); }
  empty() { this.children = []; this.text = ''; }
  contains(n: unknown): boolean { return n === this || this.children.some(c => c.contains(n)); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  querySelector(selector: string) { return this.all().find(c => selector.startsWith('[data-group=') ? c.dataset.group === selector.split('"')[1] : selector.startsWith('.') ? c.className.split(' ').includes(selector.slice(1)) : c.tagName === selector) ?? null; }
  focus() { El.active = this; this.onfocus?.(); }
  click() { this.onclick?.({ preventDefault() {} }); }
  all(): El[] { return this.children.flatMap(c => [c, ...c.all()]); }
  find(cls: string) { return this.all().filter(c => c.className === cls); }
  tag(tag: string) { return this.all().filter(c => c.tagName === tag); }
}
const g = globalThis as Record<string, unknown>, real = { document: g.document, setTimeout: g.setTimeout, clearTimeout: g.clearTimeout };
/** Manual timers: the debounce runs only when a test flushes it. */
let timers: { run: () => void; ms: number }[] = [];
beforeAll(() => {
  g.document = { createElement: (tag: string) => new El(tag), get activeElement() { return El.active; } };
  g.setTimeout = (run: () => void, ms: number) => { const t = { run, ms }; timers.push(t); return t; };
  g.clearTimeout = (t: unknown) => { timers = timers.filter(x => x !== t); };
});
afterAll(() => { for (const [k, v] of Object.entries(real)) if (v === undefined) delete g[k]; else g[k] = v; });

/** A focus note 0 with `count` connections spread over three groups; counts title lookups per connection. */
function rig(count = 120, extra: Partial<CardHost> = {}) {
  const lookups: number[] = [], calls: string[] = [], nodes = Array.from({ length: count }, (_, i) => i + 1);
  const host: CardHost = {
    name: n => `ID-${n}`, color: () => 'red', title: n => { if (n) lookups.push(n); return `Note ${n}`; },
    group: n => ({ key: n % 3, label: `Group ${n % 3}` }), groups: () => ({ groups: [{ type: 'maps', out: true, nodes }], direct: count }),
    isolated: () => false, act() {}, travel: n => calls.push(`travel ${n}`), cue() {}, close: () => calls.push('close'), ...extra,
  };
  const root = new El('div'), card = new ConnectionCard(root as unknown as HTMLElement, host); timers = []; card.show(0);
  const input = root.tag('input')[0]!, list = root.find('graph-ng-connections')[0]!;
  const type = (text: string) => { input.value = text; input.oninput!(); };
  const flush = () => timers.splice(0).forEach(t => t.run());
  const key = (k: string, target: El = El.active!) => card.key({ key: k, target, altKey: false, preventDefault() {}, stopPropagation() {} } as unknown as KeyboardEvent);
  const more = () => list.find('graph-ng-connection-more')[0];
  return { card, root, input, list, lookups, calls, type, flush, key, more, rows: () => card.rows as unknown as El[], status: () => root.find('graph-ng-nav-status')[0]!.textContent };
}

test('find box debounces typing: one repaint per pause, not per keystroke', () => {
  const r = rig();
  r.type('i'); r.type('id'); r.type('id-1');
  expect(timers.map(t => t.ms)).toEqual([NAV_DEBOUNCE_MS]); expect(NAV_DEBOUNCE_MS).toBe(80);
  expect(r.status()).toBe('120 direct connections in 3 groups'); expect(r.rows()).toHaveLength(0);
  r.flush();
  expect(r.status()).toBe('32 matching connections'); expect(r.rows()).toHaveLength(32);
  // A redraw while typing is pending keeps the typed text instead of dropping it.
  r.type('id-12'); r.card.render(); expect(timers).toHaveLength(0);
  expect(r.root.tag('input')[0]!.value).toBe('id-12'); expect(r.status()).toBe('2 matching connections');
});

test('matches are one flat list of 50 rows with their group, paged by "Show 50 more"; clearing restores the sections', () => {
  const r = rig(120);
  // Open one section before searching; the query must not disturb it.
  r.list.find('graph-ng-connection-group').find(t => t.textContent.includes('Group 1'))!.click();
  const expanded = () => r.list.find('graph-ng-connection-group').map(t => t.attrs['aria-expanded']);
  const before = expanded(); expect(before.filter(x => x === 'true')).toHaveLength(1);
  r.type('note'); r.flush();
  expect(r.list.find('graph-ng-connection-section')).toHaveLength(0);
  expect(r.rows()).toHaveLength(50); expect(r.more()!.textContent).toBe('Show 50 more');
  expect(r.rows()[0]!.find('graph-ng-connection-label')[0]!.textContent).toMatch(/^Group \d$/);
  r.more()!.click(); expect(r.rows()).toHaveLength(100); expect(El.active).toBe(r.rows()[50]!); expect(r.more()!.textContent).toBe('Show 20 more');
  r.more()!.click(); expect(r.rows()).toHaveLength(120); expect(r.more()).toBeUndefined();
  // A new query starts again at one page.
  r.type('id-1'); r.flush(); expect(r.rows()).toHaveLength(32); r.type('note'); r.flush(); expect(r.rows()).toHaveLength(50);
  r.type(''); r.flush();
  expect(expanded()).toEqual(before); expect(r.rows()).toHaveLength(40); expect(r.list.find('graph-ng-connection-label')).toHaveLength(0);
});

test('find box keys: Down enters the results, Up returns, Enter travels, Escape clears then closes', () => {
  const r = rig();
  r.type('id-1'); r.flush(); r.input.focus();
  expect(r.key('ArrowDown')).toBe(true); expect(El.active).toBe(r.rows()[0]!);
  expect(r.key('ArrowDown')).toBe(true); expect(El.active).toBe(r.rows()[1]!);
  r.key('ArrowUp'); expect(El.active).toBe(r.rows()[0]!);
  r.key('ArrowUp'); expect(El.active).toBe(r.input);
  // Other keys in the box stay with the text field.
  expect(r.key('l')).toBe(true); expect(El.active).toBe(r.input);
  r.key('ArrowDown'); r.key('ArrowDown'); r.key('Enter');
  expect(r.calls).toEqual(['travel 15']);
  r.input.focus(); r.key('Escape');
  expect(r.input.value).toBe(''); expect(r.status()).toBe('120 direct connections in 3 groups'); expect(El.active).toBe(r.input); expect(r.calls).toEqual(['travel 15']);
  r.key('Escape'); expect(r.calls).toEqual(['travel 15', 'close']);
  // Escape also clears text still waiting on the debounce.
  r.type('pending'); r.key('Escape', r.input); expect(r.input.value).toBe(''); expect(timers).toHaveLength(0); expect(r.calls).toHaveLength(2);
});

test('titles are fetched only for drawn rows and memoized for the card build', () => {
  const r = rig(120), fresh = () => r.lookups.splice(0).length, toggle = () => r.list.find('graph-ng-connection-group')[0]!;
  expect(fresh()).toBe(0); // 120 connections over three closed sections: no rows, no titles
  toggle().click(); expect(fresh()).toBe(40);
  toggle().click(); toggle().click(); expect(fresh()).toBe(0); // repaints reuse the memo
  r.type('note'); r.flush(); expect(fresh()).toBe(80); // searching needs every title, each once
  r.type('id-1'); r.flush(); r.type(''); r.flush(); expect(fresh()).toBe(0);
  r.card.render(); expect(fresh()).toBe(40); // a new build fetches again, only for the 40 drawn rows
});

test('neighbourhood mask: zero through three hops, distinct frontier, transparent carriers and additive branches', () => {
  const g = graph(), run = (h: number, expanded = new Set<number>(), base = g.all, on = g.on) => neighbourhood(0, h, expanded, g.inc, g.p, on, base);
  expect([...reach(0, g.inc, g.p, g.on, g.all, 0).nodes]).toEqual([0]);
  expect([...reach(0, g.inc, g.p, g.on, g.all, 3).nodes]).toContain(6);
  const zero = run(0); expect([...zero.frontier]).toEqual([[0, 5]]); expect(zero.mask[9]).toBe(0);
  const one = run(1); expect(one.mask[9]).toBe(1); expect(one.mask[10]).toBe(1); expect([...one.frontier]).toEqual([[1, 1], [4, 1]]);
  const more = run(1, new Set([1, 5])); expect(more.mask[5]).toBe(1); expect(more.mask[6]).toBe(1); expect(more.mask[8]).toBe(0); expect(more.mask[4]).toBe(1);
  expect([...run(1).mask]).toEqual([...one.mask]);
  const base = g.all.slice(); base[1] = 0;
  const filtered = run(1, new Set([1, 5]), base); expect(filtered.mask[6]).toBe(0); expect(filtered.mask[5]).toBe(0); expect(filtered.mask[1]).toBe(0);
  expect([...run(3, new Set(), g.all, () => false).frontier]).toEqual([]);
  expect(run(3, new Set(), g.all, () => false).mask.reduce((a, b) => a + b)).toBe(1);
});
test('neighbourhood scan budget includes carrier fan-out and visibly reports incomplete traversal', () => {
  // One incoming source leg and 598 outgoing target legs, not 599 unrelated co-sources.
  const n = 600, source = new Uint32Array(n - 1), target = Uint32Array.from({ length: n - 1 }, (_, i) => i + 1);
  source[0] = 1; target[0] = 0;
  const p = { nodeCount: n, source, target, type: new Uint32Array(n - 1), types: ['link'], carrier: new Uint32Array(n - 1), carrierNodes: new Uint32Array(n) }; p.carrierNodes[0] = 1;
  const inc = incidentEdges(p), all = new Uint8Array(n).fill(1);
  const bounded = reach(1, inc, p, () => true, all, 1, 2); expect(bounded.truncated).toBe(true); expect(bounded.nodes.size).toBeLessThan(4);
  const result = neighbourhood(1, 3, new Set(), inc, p, () => true, all);
  expect(result.partial).toBe(true); expect(result.mask[1]).toBe(1);
});

test('neighbourhood remains bounded at 16k nodes / 55k edges and never admits excluded nodes', () => {
  const n = 16000, m = 55000, source = Uint32Array.from({ length: m }, (_, i) => i % n), target = Uint32Array.from(source, (v, i) => (v + 1 + (Math.floor(i / n) % 7) * 17) % n);
  const p = { nodeCount: n, source, target, type: new Uint32Array(m), types: ['edge'], carrier: new Uint32Array(m).fill(NONE), carrierNodes: new Uint32Array(n) };
  const base = new Uint8Array(n).fill(1); for (let i = 100; i < n; i += 31) base[i] = 0;
  let checked = 0;
  const result = neighbourhood(0, 3, new Set(), incidentEdges(p), p, () => { checked++; return true; }, base);
  expect(result.partial).toBe(false); expect(result.mask[0]).toBe(1); expect(result.mask.length).toBe(n);
  expect(checked).toBeLessThanOrEqual(200000);
  for (let i = 0; i < n; i++) if (!base[i]) expect(result.mask[i]).toBe(0);
  for (const [node, count] of result.frontier) { expect(result.mask[node]).toBe(1); expect(count).toBeGreaterThan(0); }
});

test('neighbourhood travel reveals: a shown target joins alone, with its linking dot, only while it touches the region', () => {
  const g = graph(), run = (h: number, shown: number[], base = g.all) => neighbourhood(0, h, new Set(), g.inc, g.p, g.on, base, shown);
  const ones = (mask: Uint8Array) => [...mask.keys()].filter(i => mask[i]);
  // Reach 0 plus the target 10: the relationship-note dot 9 that links it comes too, and nothing else.
  expect(ones(run(0, [10]).mask)).toEqual([0, 9, 10]);
  // 5 touches the region through 1; 6 then touches 5, in visit order. 8 (beyond 4) stays hidden.
  const chain = run(1, [5, 6]); expect(chain.mask[5]).toBe(1); expect(chain.mask[6]).toBe(1); expect(chain.mask[8]).toBe(0);
  expect(chain.frontier.get(1)).toBeUndefined(); expect(chain.frontier.get(4)).toBe(1);
  // A target that does not touch the region is not admitted; neither is a filtered one.
  expect(run(1, [6]).mask[6]).toBe(0);
  const base = g.all.slice(); base[5] = 0; expect(ones(run(1, [5, 6], base).mask)).toEqual(ones(run(1, []).mask));
  // Expanding a travel-revealed note works whatever the order: 5 is shown, then expanded to reach 6.
  expect(neighbourhood(0, 1, new Set([5]), g.inc, g.p, g.on, g.all, [5]).mask[6]).toBe(1);
  expect(run(1, [6, 5]).mask[6]).toBe(1);
});


test('card exposes two primary actions, keeps secondary actions in a closed disclosure, and removes duplicate visit chips', () => {
  const r = rig(3), primary = r.root.find('graph-ng-card-primary')[0]!, more = r.root.find('graph-ng-card-more')[0]!;
  expect(primary.tag('button').map(b => b.textContent)).toEqual(['Open note', 'Show only connections']);
  expect(more.open).toBe(false);
  expect(more.children).toHaveLength(2);
  expect(more.children[1]!.className).toBe('graph-ng-disclosure-body');
  expect(more.children[1]!.tag('button')).toHaveLength(4);
  expect(more.tag('summary')[0]!.textContent).toBe('More actions');
  expect(more.tag('button').map(b => b.textContent)).toEqual(['New tab', 'Open to the right', 'Focus here', 'Copy link']);
  more.open = true; more.tag('button')[0]!.focus(); r.key('Escape');
  expect(more.open).toBe(false); expect(El.active).toBe(more.tag('summary')[0]!); expect(r.calls).toEqual([]);
  r.card.show(1); expect(r.root.find('graph-ng-card-trail')).toEqual([]); expect(r.card.history.items).toEqual([0, 1]);
  r.key('Escape', r.root); expect(r.calls).toEqual(['close']);
});
test('group disclosures retain counts, declared names and focus after toggling', () => {
  const r = rig(), group = r.list.find('graph-ng-connection-group')[0]!;
  expect(group.tagName).toBe('summary'); expect(group.attrs['aria-expanded']).toBe('false');
  expect(group.children.at(-1)!.textContent).toBe('40'); expect(group.tag('svg')[0]!.attrs['data-icon']).toBe('chevron-right');
  group.click(); const next = r.list.find('graph-ng-connection-group')[0]!;
  expect(next.attrs['aria-expanded']).toBe('true'); expect(El.active).toBe(next); expect(r.rows()).toHaveLength(40);
});

test('card rows use concise referenced names, readable relationship endpoints and middle truncation', () => {
  const root = new El('div'), long = 'Source '.repeat(20) + 'ending';
  const host: CardHost = { name: n => n ? 'opaque-record' : 'Anchor', title: n => n ? long + ' note' : '', color: () => 'red', relationship: n => n ? { name: long + ' → Target', type: 'supports' } : undefined, groups: () => ({ groups: [{ type: 'link', out: true, nodes: [1] }], direct: 1 }), isolated: () => false, act() {}, travel() {}, cue() {}, close() {} };
  const card = new ConnectionCard(root as unknown as HTMLElement, host); card.show(0);
  const row = card.rows[0] as unknown as El, label = row.find('graph-ng-connection-title')[0]!;
  expect(row.attrs['aria-label']).toBeUndefined(); expect(row.attrs['aria-labelledby']).toBe(label.id);
  expect(label.textContent).toContain('…'); expect(label.textContent.endsWith('ending note')).toBe(true); expect(label.title).toBe(long + ' note');
  expect(row.textContent).toContain('→ Target (supports)'); expect(row.textContent).toContain('→ link'); expect(row.textContent).toContain('opaque-record');
  card.size = [320, 200]; row.focus(); expect(label.textContent).toBe(label.title); expect(card.size).toBeUndefined();
  card.size = [320, 240]; (row as any).onblur(); expect(label.textContent).toContain('…'); expect(card.size).toBeUndefined();
});

test('isolation retains traversed legs, not unrelated links between retained neighbours', () => {
  const g = graph(), run = (h = 1, expanded = new Set<number>(), on: (e: number) => boolean = g.on, shown: number[] = []) => neighbourhood(0, h, expanded, g.inc, g.p, on, g.all, shown);
  const first = run();
  expect([...first.edges].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 8, 9]);
  expect(first.mask[1]).toBe(1); expect(first.mask[2]).toBe(1); expect(first.edges.has(7)).toBe(false);
  expect(first.mask[9]).toBe(1); expect(first.mask[10]).toBe(1);
  expect(run(2).edges.has(7)).toBe(true); expect(run(1, new Set([1])).edges.has(5)).toBe(true);
  expect(run(1, new Set(), e => g.p.type[e] === 1).edges).toEqual(new Set([2, 3, 4]));
  const travel = run(1, new Set(), g.on, [5]); expect(travel.edges.has(5)).toBe(true); expect(travel.mask[5]).toBe(1);
});


test('card clarity: equal filenames retain their own group and full folder', () => {
  const folders = ['West/Long/'.repeat(8) + 'Shelf', 'East/Shelf'];
  const r = rig(1, { name: () => 'Index', path: n => `${folders[n]}/Index.md` });
  for (const n of [0, 1]) {
    r.card.show(n); const line = r.root.find('graph-ng-card-identity')[0]!;
    expect(line.textContent).toContain(`Group ${n}`); expect(line.title).toContain(folders[n]!);
    expect(line.textContent).toContain('Shelf');
  }
});
test('card identity shows a matching first folder only once and keeps the full note path in the tooltip', () => {
  for (const folder of ['Group 0', 'Group 0/Nearest', 'Group 01/Nearest']) {
    const path = `${folder}/Index.md`, line = rig(0, { path: () => path }).root.find('graph-ng-card-identity')[0]!;
    expect(line.children.map(c => c.textContent)).toEqual(folder === 'Group 0' ? ['Group 0'] : ['Group 0', folder.startsWith('Group 0/') ? 'Nearest' : folder]);
    expect(line.title).toContain(path);
  }
});
test('card clarity: only existing neighbours get declared parent and child roles', () => {
  // 0 has parents 1 and 4; 2 has parents 0 and 1. 4 is not a listed neighbour.
  const up = { offsets: Uint32Array.of(0, 2, 2, 4, 4, 4), targets: Uint32Array.of(1, 4, 0, 1) };
  for (const hierarchy of [up, undefined]) {
    const r = rig(3, { up: hierarchy }); const rows = r.rows(); expect(rows).toHaveLength(3);
    const meta = (n: number) => rows.find(row => row.textContent.includes(`Note ${n}`))!.find('graph-ng-connection-relation')[0]!.textContent;
    expect(meta(1)).toBe(hierarchy ? 'Parent, → maps' : '→ maps'); expect(meta(2)).toBe(hierarchy ? 'Child, → maps' : '→ maps'); expect(meta(3)).toBe('→ maps');
  }
});
test('card clarity: a folded empty card has a visible summary outside its navigator', () => {
  const r = rig(0); r.root.dataset.folded = 'true';
  expect(r.root.children.find(c => c.className === 'graph-ng-card-empty')?.textContent).toContain('No connections');
  const empty = r.root.find('graph-ng-card-empty')[0]!;
  expect(empty.attrs.role).toBe('status'); expect(r.root.children.indexOf(empty)).toBeGreaterThan(r.root.children.indexOf(r.root.find('graph-ng-card-primary')[0]!));
  expect(r.root.tag('input')).toHaveLength(0); expect(r.root.find('graph-ng-nav-status')).toHaveLength(0); expect(r.root.find('graph-ng-isolate-toggle')).toHaveLength(0);
  expect(rig(0, { isolated: () => true }).root.find('graph-ng-isolate-toggle')[0]!.textContent).toBe('Show all notes');
  expect(() => r.card.showAll()).not.toThrow(); expect(rig(1).root.find('graph-ng-card-empty')).toHaveLength(0);
});
test('card clarity: one connection is singular in the group accessibility label and live count', () => {
  const r = rig(1); expect(r.list.find('graph-ng-connection-group')[0]!.attrs['aria-label']).toBe('Group 1, 1 connection'); expect(r.status()).toBe('1 direct connection in 1 group');
});

test('card review: hidden type and hidden neighbour qualify the empty status but self-loops do not', () => {
  const g = graph(), mask = g.all.slice(); mask[0] = 0;
  for (const [node,on,vis,want] of [[6,()=>false,g.all,'No connections in this view'],[3,g.on,mask,'No connections in this view'],[7,g.on,g.all,'No connections']] as const) {
    const r=rig(0,{groups:()=>connectionGroups(node,g.inc,g.p,on,vis,g.order)});
    const status=r.root.find('graph-ng-card-empty')[0]!; expect(status.attrs.role).toBe('status'); expect(status.text).toBe(want);
  }
});
test('card review: parent row identifies the travelled relationship note and its actual mentions edge', () => {
  const r=rig(1,{ name:n=>n?'R':'C', title:()=>'',up:{offsets:Uint32Array.of(0,1,1),targets:Uint32Array.of(1)}, relationship:()=>({name:'S → T',type:'relates'}),groups:()=>({groups:[{type:'mentions',out:true,nodes:[1]}],direct:1}) });
  const row=r.rows()[0]!; expect(row.find('graph-ng-connection-title')[0]!.textContent).toBe('R'); expect(row.textContent).toContain('S → T'); expect(row.textContent).toContain('relates'); expect(row.textContent).toContain('Parent, → mentions'); row.click(); expect(r.calls).toEqual(['travel 1']);
});
test('card review: leaving isolation from an empty card focuses Open note', () => {
  let active=true;const r=rig(0,{isolated:()=>active,act:()=>{active=false;r.card.render();}});const old=r.root.find('graph-ng-isolate-toggle')[0]!;old.focus();old.click();expect(El.active).toBe(r.root.find('mod-cta')[0]!);
});


test('card second review: large endpoint caption has bounded readable text and a full tooltip', () => {
  const endpoints = Array.from({ length: 300 }, (_, i) => `Note ${i}`).join(', ') + ' → Last', caption = `${endpoints} (relates)`;
  const r = rig(1, { name: n => n ? 'Destination' : 'Selected', title: () => '', relationship: () => ({ name: endpoints, type: 'relates' }), groups: () => ({ groups: [{ type: 'mentions', out: true, nodes: [1] }], direct: 1 }) });
  const row = r.rows()[0]!, secondary = row.find('graph-ng-endpoints')[0]!, detail = row.find('graph-ng-connection-relation')[0]!;
  expect(secondary.textContent.length).toBeLessThanOrEqual(72); expect(secondary.textContent).toContain('…'); expect(secondary.title).toBe(caption);
  expect(row.attrs['aria-describedby']).toBe(detail.id); expect(detail.textContent).not.toContain(endpoints); expect(detail.textContent).toContain('→ mentions');
  expect(row.find('graph-ng-connection-title')[0]!.textContent).toBe('Destination');
});

test('card parent header: singular and plural labels, middle truncation, travel with back history, and hover or focus cues', () => {
  const exact36 = 'Exact-36-char-parent-name-0123456789';
  const longName = 'Long-parent-heading-alpha-beta-gamma-suffix';
  const names = ['Child-zero', exact36, 'Child-two', longName];
  const up = { offsets: Uint32Array.of(0, 1, 1, 3, 3), targets: Uint32Array.of(1, 1, 3) };
  const travels: number[] = [], cues: number[] = [];
  let card!: ConnectionCard;
  const host: CardHost = {
    name: n => names[n]!, color: () => 'red',
    groups: () => ({ groups: [{ type: 'links', out: true, nodes: [1] }], direct: 1 }),
    up, isolated: () => false, act() {},
    travel: n => { travels.push(n); card.show(n); },
    cue: n => cues.push(n),
    close() {},
  };
  const root = new El('div');
  card = new ConnectionCard(root as unknown as HTMLElement, host);
  card.show(0);

  // Single parent: singular label, exact 36-char name is not truncated, full aria-label and title.
  const bar = root.find('graph-ng-card-parents')[0]!;
  expect(bar.children).toHaveLength(2);
  expect(bar.children[0]!.tagName).toBe('span');
  expect(bar.children[0]!.textContent).toBe('Parent');
  const btn = bar.children[1]!;
  expect(btn.tagName).toBe('button');
  expect(btn.className).toBe('graph-ng-card-parent');
  expect(btn.textContent).toBe(exact36);
  expect(btn.title).toBe(exact36);
  expect(btn.attrs['aria-label']).toBe('Parent: ' + exact36);

  // Hover and focus cue the parent; mouseleave and blur clear the cue.
  cues.length = 0;
  btn.onmouseenter!(); btn.onmouseleave!(); btn.focus(); btn.onblur!();
  expect(cues).toEqual([1, -1, 1, -1]);

  // Clicking a visible parent travels to it and enables Back history to return to the child.
  btn.focus(); btn.click();
  expect(travels).toEqual([1]);
  expect(card.node).toBe(1);
  expect(card.history.items).toEqual([0, 1]);
  expect(card.history.at).toBe(1);
  expect(root.contains(El.active)).toBe(true);
  expect(root.find('graph-ng-card-parents')).toHaveLength(0);
  const back = root.tag('button').find(b => b.attrs['aria-label'] === 'Back')!;
  expect(back.disabled).toBe(false);
  back.click();
  expect(travels).toEqual([1, 0]);
  expect(card.node).toBe(0);
  expect(card.history.items).toEqual([0, 1]);
  expect(card.history.at).toBe(0);

  // Multiple parents: plural label, >36-char name middle-truncated to 36 code points with full tooltip and aria-label.
  card.show(2);
  const multi = root.find('graph-ng-card-parents')[0]!;
  expect(multi.children).toHaveLength(3);
  expect(multi.children[0]!.textContent).toBe('Parents');
  const btns = multi.find('graph-ng-card-parent');
  expect(btns).toHaveLength(2);
  expect(btns.every(b => b.tagName === 'button')).toBe(true);
  const second = btns[1]!;
  expect(Array.from(second.textContent).length).toBe(36);
  expect(second.textContent).toContain('…');
  expect(second.textContent.startsWith('Long-parent-headin')).toBe(true);
  expect(second.textContent.endsWith('beta-gamma-suffix')).toBe(true);
  expect(second.title).toBe(longName);
  expect(second.attrs['aria-label']).toBe('Parent: ' + longName);
  cues.length = 0;
  second.onmouseenter!(); second.onmouseleave!(); second.focus(); second.onblur!();
  expect(cues).toEqual([3, -1, 3, -1]);
  travels.length = 0;
  second.click();
  expect(travels).toEqual([3]);
  expect(card.node).toBe(3);
});

test('card parent header remains visible and clickable on empty cards and collapsed large hubs', () => {
  const emptyUp = { offsets: Uint32Array.of(0, 1, 1), targets: Uint32Array.of(1) };
  const empty = rig(0, { up: emptyUp, name: n => n ? 'Root-topic' : 'Leaf-note', groups: () => ({ groups: [], direct: 0 }) });
  expect(empty.root.find('graph-ng-card-empty')).toHaveLength(1);
  expect(empty.root.find('graph-ng-navigator')).toHaveLength(0);
  expect(empty.rows()).toHaveLength(0);
  const emptyBar = empty.root.find('graph-ng-card-parents')[0]!;
  expect(empty.root.children.indexOf(emptyBar)).toBeLessThan(empty.root.children.indexOf(empty.root.find('graph-ng-card-primary')[0]!));
  expect(emptyBar.children[0]!.textContent).toBe('Parent');
  const emptyBtn = emptyBar.find('graph-ng-card-parent')[0]!;
  expect(emptyBtn.tagName).toBe('button');
  expect(emptyBtn.textContent).toBe('Root-topic');
  expect(emptyBtn.attrs['aria-label']).toBe('Parent: Root-topic');
  emptyBtn.click();
  expect(empty.calls).toEqual(['travel 1']);

  const scoped = rig(0, { up: emptyUp, groups: () => ({ groups: [], direct: 0, hidden: true }) });
  expect(scoped.root.find('graph-ng-card-empty')[0]!.text).toBe('No connections in this view');
  expect(scoped.root.find('graph-ng-card-parents')[0]!.tag('button')).toHaveLength(1);

  // Over 50 connections across multiple groups: sections start collapsed, yet header parent button stays visible.
  const hubOffsets = new Uint32Array(122).fill(1);
  hubOffsets[0] = 0;
  const hub = rig(120, { up: { offsets: hubOffsets, targets: Uint32Array.of(99) } });
  expect(hub.rows()).toHaveLength(0);
  expect(hub.list.find('graph-ng-connection-group').every(g => g.attrs['aria-expanded'] === 'false')).toBe(true);
  const hubBar = hub.root.find('graph-ng-card-parents')[0]!;
  expect(hub.root.children.indexOf(hubBar)).toBeLessThan(hub.root.children.indexOf(hub.root.find('graph-ng-navigator')[0]!));
  const hubBtn = hubBar.find('graph-ng-card-parent')[0]!;
  expect(hubBtn.tagName).toBe('button');
  expect(hubBtn.textContent).toBe('ID-99');
  expect(hubBtn.attrs['aria-label']).toBe('Parent: ID-99');
  hubBtn.click();
  expect(hub.calls).toEqual(['travel 99']);
});

test('card parent header renders hidden parents as non-interactive spans and supports mixed visibility', () => {
  const longHidden = 'Filtered-out-parent-container-prefix-ending-here';
  const cues: number[] = [];
  const r1 = rig(0, {
    up: { offsets: Uint32Array.of(0, 1, 1), targets: Uint32Array.of(1) },
    name: n => n === 1 ? longHidden : 'Child',
    visible: p => p !== 1,
    cue: n => cues.push(n),
  });
  cues.length = 0;
  const bar1 = r1.root.find('graph-ng-card-parents')[0]!;
  expect(bar1.children).toHaveLength(2);
  expect(bar1.children[0]!.textContent).toBe('Parent');
  expect(bar1.tag('button')).toHaveLength(0);
  const span = bar1.children[1]!;
  expect(span.tagName).toBe('span');
  expect(span.className).toBe('graph-ng-card-parent is-hidden');
  expect(span.textContent.endsWith(' (hidden)')).toBe(true);
  expect(span.textContent).toContain('…');
  expect(Array.from(span.textContent.slice(0, -' (hidden)'.length)).length).toBe(36);
  expect(span.title).toBe(longHidden + ' (hidden)');
  expect(span.attrs['aria-label']).toBeUndefined();
  expect(span.onclick).toBeUndefined();
  expect(span.onmouseenter).toBeUndefined();
  expect(span.onmouseleave).toBeUndefined();
  expect(span.onfocus).toBeUndefined();
  expect(span.onblur).toBeUndefined();
  span.click(); span.focus();
  expect(r1.calls).toEqual([]);
  expect(cues).toEqual([]);

  // Mixed visibility: 1 visible parent and 1 hidden parent render plural label, 1 button and 1 hidden span.
  const mixedCues: number[] = [];
  const r2 = rig(0, {
    up: { offsets: Uint32Array.of(0, 2, 2, 2), targets: Uint32Array.of(1, 2) },
    name: n => ['Child', 'Visible-parent', 'Filtered-parent'][n]!,
    visible: p => p === 1,
    cue: n => mixedCues.push(n),
  });
  mixedCues.length = 0;
  const bar2 = r2.root.find('graph-ng-card-parents')[0]!;
  expect(bar2.children).toHaveLength(3);
  expect(bar2.children[0]!.textContent).toBe('Parents');
  expect(bar2.tag('button')).toHaveLength(1);
  const visibleBtn = bar2.tag('button')[0]!;
  expect(visibleBtn.className).toBe('graph-ng-card-parent');
  expect(visibleBtn.textContent).toBe('Visible-parent');
  expect(visibleBtn.title).toBe('Visible-parent');
  expect(visibleBtn.attrs['aria-label']).toBe('Parent: Visible-parent');
  const hiddenSpans = bar2.find('graph-ng-card-parent is-hidden');
  expect(hiddenSpans).toHaveLength(1);
  const hiddenSpan = hiddenSpans[0]!;
  expect(hiddenSpan.tagName).toBe('span');
  expect(hiddenSpan.textContent).toBe('Filtered-parent (hidden)');
  expect(hiddenSpan.title).toBe('Filtered-parent (hidden)');
  expect(hiddenSpan.onclick).toBeUndefined();
  hiddenSpan.click(); hiddenSpan.focus();
  expect(r2.calls).toEqual([]);
  expect(mixedCues).toEqual([]);
  visibleBtn.onmouseenter!(); visibleBtn.onmouseleave!(); visibleBtn.click();
  expect(mixedCues).toEqual([1, -1]);
  expect(r2.calls).toEqual(['travel 1']);
});

test('card omits the parent header when up is absent or the node has no declared parents', () => {
  expect(rig(2, { up: undefined }).root.find('graph-ng-card-parents')).toHaveLength(0);
  const withUp = rig(0, { up: { offsets: Uint32Array.of(0, 0, 1, 1), targets: Uint32Array.of(0) } });
  expect(withUp.root.find('graph-ng-card-parents')).toHaveLength(0);
  withUp.card.show(1);
  expect(withUp.root.find('graph-ng-card-parents')).toHaveLength(1);
  withUp.card.show(2);
  expect(withUp.root.find('graph-ng-card-parents')).toHaveLength(0);
  withUp.card.show(0);
  expect(withUp.root.find('graph-ng-card-parents')).toHaveLength(0);
});

test('card parent header treats untrusted parent names as text only for visible and hidden chips', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const r = rig(0, {
    up: { offsets: Uint32Array.of(0, 2, 2, 2), targets: Uint32Array.of(1, 2) },
    name: n => n ? payload : 'Anchor',
    visible: p => p === 1,
  });
  const bar = r.root.find('graph-ng-card-parents')[0]!;
  const btn = bar.tag('button')[0]!;
  const hiddenSpan = bar.find('graph-ng-card-parent is-hidden')[0]!;
  expect(bar.tag('img')).toHaveLength(0);
  expect(btn.children).toHaveLength(0);
  expect(btn.text).toBe(payload);
  expect(btn.textContent).toBe(payload);
  expect(btn.title).toBe(payload);
  expect(btn.attrs['aria-label']).toBe('Parent: ' + payload);
  expect(hiddenSpan.children).toHaveLength(0);
  expect(hiddenSpan.text).toBe(payload + ' (hidden)');
  expect(hiddenSpan.textContent).toBe(payload + ' (hidden)');
  expect(hiddenSpan.title).toBe(payload + ' (hidden)');
});

test('card parent header bounds-checks short offsets, expands past 8 with focus preservation, and resets on node switch', () => {
  const shortUp = rig(2, { up: { offsets: Uint32Array.of(0, 1), targets: Uint32Array.of(0) } });
  shortUp.card.show(1);
  expect(shortUp.root.find('graph-ng-card-parents')).toHaveLength(0);

  // Nodes 0 and 12 each declare 11 parents (1..11) so switching nodes verifies the limit resets to 8.
  const eleven = Array.from({ length: 11 }, (_, i) => i + 1);
  const targets = Uint32Array.from([...eleven, ...eleven]);
  const offsets = new Uint32Array(14);
  offsets.fill(11, 1, 13);
  offsets[13] = 22;
  const capped = rig(0, { up: { offsets, targets }, name: n => n === 0 || n === 12 ? `Anchor-${n}` : `Parent-${n}` });

  const bar = capped.root.find('graph-ng-card-parents')[0]!;
  expect(bar.children[0]!.textContent).toBe('Parents');
  expect(bar.children.some(c => c.textContent.startsWith('+'))).toBe(false);
  const initialButtons = bar.tag('button');
  expect(initialButtons.map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Parent-${i + 1}`), 'Show 3 more']);
  const showMore = initialButtons.at(-1)!;
  expect(showMore.className).toBe('graph-ng-card-parent');
  expect(showMore.attrs['aria-label']).toBe('Show more parents');

  // Clicking Show 3 more reveals all 11 parents, removes the Show more button, restores focus, and keeps scrollTop.
  capped.root.scrollTop = 37;
  showMore.focus();
  showMore.click();
  const expanded = capped.root.find('graph-ng-card-parents')[0]!;
  const expandedButtons = expanded.tag('button');
  expect(expandedButtons.map(b => b.textContent)).toEqual(Array.from({ length: 11 }, (_, i) => `Parent-${i + 1}`));
  expect(expandedButtons.some(b => b.textContent.includes('Show '))).toBe(false);
  expect(El.active).toBe(expandedButtons[8]!);
  expect(El.active!.textContent).toBe('Parent-9');
  expect(capped.root.scrollTop).toBe(37);

  // Switching to another node resets the parent limit back to 8.
  capped.card.show(12);
  const switched = capped.root.find('graph-ng-card-parents')[0]!;
  expect(switched.tag('button').map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Parent-${i + 1}`), 'Show 3 more']);
  capped.card.show(0);
  expect(capped.root.find('graph-ng-card-parents')[0]!.tag('button').map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Parent-${i + 1}`), 'Show 3 more']);
});

test('reverseHierarchy handles undefined/empty up, trees, multi-parent DAGs, out-of-bounds parents, and ascending child order', () => {
  const sliceOf = (csr: { offsets: Uint32Array; targets: Uint32Array }, id: number) => [...csr.targets.subarray(csr.offsets[id], csr.offsets[id + 1])];

  expect(reverseHierarchy(undefined)).toBeUndefined();
  expect(reverseHierarchy({ offsets: Uint32Array.of(0, 0, 0), targets: new Uint32Array(0) })).toBeUndefined();

  // Single-parent tree: 0 <- {1, 3}, 1 <- {2, 4}.
  const tree = reverseHierarchy({ offsets: Uint32Array.of(0, 0, 1, 2, 3, 4), targets: Uint32Array.of(0, 1, 0, 1) })!;
  expect([...tree.offsets]).toEqual([0, 2, 4, 4, 4, 4]);
  expect([...tree.targets]).toEqual([1, 3, 2, 4]);
  expect(sliceOf(tree, 0)).toEqual([1, 3]);
  expect(sliceOf(tree, 1)).toEqual([2, 4]);
  expect(sliceOf(tree, 2)).toEqual([]);
  expect(sliceOf(tree, 3)).toEqual([]);
  expect(sliceOf(tree, 4)).toEqual([]);

  // Multi-parent DAG: 1 -> [0], 2 -> [1, 0], 3 -> [0, 1]; children stay in deterministic ascending node order.
  const dag = reverseHierarchy({ offsets: Uint32Array.of(0, 0, 1, 3, 5), targets: Uint32Array.of(0, 1, 0, 0, 1) })!;
  expect(sliceOf(dag, 0)).toEqual([1, 2, 3]);
  expect(sliceOf(dag, 1)).toEqual([2, 3]);
  expect(sliceOf(dag, 2)).toEqual([]);
  expect(sliceOf(dag, 3)).toEqual([]);

  // Out-of-bounds parent indices (>= n, including NONE) are ignored without corrupting offsets or targets.
  const oob = reverseHierarchy({ offsets: Uint32Array.of(0, 2, 4, 6), targets: Uint32Array.of(3, 999, 0, NONE, 0, 4) })!;
  expect([...oob.offsets]).toEqual([0, 2, 2, 2]);
  expect([...oob.targets]).toEqual([1, 2]);

  // All out-of-bounds targets produce empty targets and zeroed offsets cleanly.
  const allOob = reverseHierarchy({ offsets: Uint32Array.of(0, 1, 2), targets: Uint32Array.of(2, 50) })!;
  expect([...allOob.offsets]).toEqual([0, 0, 0]);
  expect([...allOob.targets]).toEqual([]);
});

test('card ancestor breadcrumb: 1-hop vs multi-hop root-to-parent order, aria-labels, travel, and hidden mid-chain ancestor', () => {
  // Chain: 3 (Leaf) -> 2 (Parent-node) -> 1 (Grandparent) -> 0 (Root).
  const names = ['Root', 'Grandparent', 'Parent-node', 'Leaf'];
  const up = { offsets: Uint32Array.of(0, 0, 1, 2, 3), targets: Uint32Array.of(0, 1, 2) };
  const cues: number[] = [];
  const r = rig(0, { up, name: n => names[n]!, cue: n => cues.push(n) });

  // 1-hop single parent renders Parent heading and 1 chip with no separator.
  r.card.show(1);
  const oneHop = r.root.find('graph-ng-card-parents')[0]!;
  expect(oneHop.children.map(c => c.textContent)).toEqual(['Parent', 'Root']);
  expect(oneHop.find('graph-ng-card-sep')).toHaveLength(0);
  expect(oneHop.tag('button')[0]!.attrs['aria-label']).toBe('Parent: Root');

  // 3-hop single-parent chain renders Ancestors heading with aria-hidden › separators in root-to-parent order.
  r.card.show(3);
  const multiHop = r.root.find('graph-ng-card-parents')[0]!;
  expect(multiHop.children.map(c => [c.tagName, c.textContent])).toEqual([
    ['span', 'Ancestors'],
    ['button', 'Root'],
    ['span', '›'],
    ['button', 'Grandparent'],
    ['span', '›'],
    ['button', 'Parent-node'],
  ]);
  const seps = multiHop.find('graph-ng-card-sep');
  expect(seps).toHaveLength(2);
  expect(seps.every(s => s.textContent === '›' && s.attrs['aria-hidden'] === 'true')).toBe(true);
  const btns = multiHop.tag('button');
  expect(btns.map(b => b.attrs['aria-label'])).toEqual(['Ancestor: Root', 'Ancestor: Grandparent', 'Parent: Parent-node']);

  // Any ancestor chip cues on hover/focus and travels on click.
  cues.length = 0;
  btns[0]!.onmouseenter!(); btns[0]!.onmouseleave!(); btns[1]!.focus(); btns[1]!.onblur!();
  expect(cues).toEqual([0, -1, 1, -1]);
  btns[0]!.click();
  btns[1]!.click();
  btns[2]!.click();
  expect(r.calls).toEqual(['travel 0', 'travel 1', 'travel 2']);

  // Hidden ancestor in the middle renders as a non-clickable (hidden) span while visible ancestors stay clickable.
  const hiddenCues: number[] = [];
  const hidden = rig(0, { up, name: n => names[n]!, visible: id => id !== 1, cue: n => hiddenCues.push(n) });
  hidden.card.show(3);
  hiddenCues.length = 0;
  const hiddenBar = hidden.root.find('graph-ng-card-parents')[0]!;
  expect(hiddenBar.children.map(c => [c.tagName, c.className, c.textContent])).toEqual([
    ['span', '', 'Ancestors'],
    ['button', 'graph-ng-card-parent', 'Root'],
    ['span', 'graph-ng-card-sep', '›'],
    ['span', 'graph-ng-card-parent is-hidden', 'Grandparent (hidden)'],
    ['span', 'graph-ng-card-sep', '›'],
    ['button', 'graph-ng-card-parent', 'Parent-node'],
  ]);
  const hiddenSpan = hiddenBar.find('graph-ng-card-parent is-hidden')[0]!;
  expect(hiddenSpan.title).toBe('Grandparent (hidden)');
  expect(hiddenSpan.onclick).toBeUndefined();
  expect(hiddenSpan.attrs['aria-label']).toBeUndefined();
  hiddenSpan.click(); hiddenSpan.focus();
  expect(hidden.calls).toEqual([]);
  expect(hiddenCues).toEqual([]);
  const visibleBtns = hiddenBar.tag('button');
  expect(visibleBtns.map(b => b.attrs['aria-label'])).toEqual(['Ancestor: Root', 'Parent: Parent-node']);
  visibleBtns[0]!.click();
  visibleBtns[1]!.click();
  expect(hidden.calls).toEqual(['travel 0', 'travel 2']);
});

test('card ancestor breadcrumb enforces 8-level cap, cycle safety, branching guard, and multi-parent flat row', () => {
  // 10-level chain: 10 -> 9 -> ... -> 1 -> 0.
  const chainOffsets = Uint32Array.from({ length: 12 }, (_, i) => i === 0 ? 0 : i - 1);
  const chainTargets = Uint32Array.from({ length: 10 }, (_, i) => i);
  const deep = rig(0, { up: { offsets: chainOffsets, targets: chainTargets }, name: n => `N-${n}` });

  // Focus 10 has 10 ancestors: caps at 8 (N-2..N-9) with a leading aria-hidden ellipsis.
  deep.card.show(10);
  const cappedBar = deep.root.find('graph-ng-card-parents')[0]!;
  expect(cappedBar.children[0]!.textContent).toBe('Ancestors');
  expect(cappedBar.children[1]!.tagName).toBe('span');
  expect(cappedBar.children[1]!.className).toBe('graph-ng-card-sep');
  expect(cappedBar.children[1]!.textContent).toBe('…');
  expect(cappedBar.children[1]!.attrs['aria-hidden']).toBe('true');
  const deepBtns = cappedBar.tag('button');
  expect(deepBtns.map(b => b.textContent)).toEqual(['N-2', 'N-3', 'N-4', 'N-5', 'N-6', 'N-7', 'N-8', 'N-9']);
  expect(deepBtns.map(b => b.attrs['aria-label'])).toEqual([
    'Ancestor: N-2', 'Ancestor: N-3', 'Ancestor: N-4', 'Ancestor: N-5',
    'Ancestor: N-6', 'Ancestor: N-7', 'Ancestor: N-8', 'Parent: N-9',
  ]);
  const deepSeps = cappedBar.find('graph-ng-card-sep');
  expect(deepSeps.map(s => s.textContent)).toEqual(['…', '›', '›', '›', '›', '›', '›', '›']);
  expect(deepSeps.every(s => s.attrs['aria-hidden'] === 'true')).toBe(true);

  // Exact 8-level chain (focus 8 -> 7..0): renders all 8 ancestors with NO leading ellipsis.
  deep.card.show(8);
  const exact8 = deep.root.find('graph-ng-card-parents')[0]!;
  expect(exact8.tag('button').map(b => b.textContent)).toEqual(['N-0', 'N-1', 'N-2', 'N-3', 'N-4', 'N-5', 'N-6', 'N-7']);
  expect(exact8.find('graph-ng-card-sep').map(s => s.textContent)).toEqual(['›', '›', '›', '›', '›', '›', '›']);

  // Cycle safety: 2-node cycle A (0) -> B (1) -> A (0) terminates cleanly with no duplicate chips.
  const cyc2 = rig(0, { up: { offsets: Uint32Array.of(0, 1, 2), targets: Uint32Array.of(1, 0) }, name: n => ['A', 'B'][n]! });
  const cyc2Bar = cyc2.root.find('graph-ng-card-parents')[0]!;
  expect(cyc2Bar.children.map(c => c.textContent)).toEqual(['Parent', 'B']);
  expect(cyc2Bar.find('graph-ng-card-sep')).toHaveLength(0);

  // Cycle safety: 3-node lasso A (0) -> B (1) -> C (2) -> B (1) terminates at C without repeating B.
  const cyc3 = rig(0, { up: { offsets: Uint32Array.of(0, 1, 2, 3), targets: Uint32Array.of(1, 2, 1) }, name: n => ['A', 'B', 'C'][n]! });
  const cyc3Bar = cyc3.root.find('graph-ng-card-parents')[0]!;
  expect(cyc3Bar.children.map(c => c.textContent)).toEqual(['Ancestors', 'C', '›', 'B']);

  // Cycle safety: 9-node cycle (0 -> 1 -> ... -> 8 -> 0) renders 8 unique ancestors and omits ellipsis because next parent is already seen.
  const cyc9 = rig(0, {
    up: { offsets: Uint32Array.from({ length: 10 }, (_, i) => i), targets: Uint32Array.of(1, 2, 3, 4, 5, 6, 7, 8, 0) },
    name: n => `C-${n}`,
  });
  const cyc9Bar = cyc9.root.find('graph-ng-card-parents')[0]!;
  expect(cyc9Bar.tag('button').map(b => b.textContent)).toEqual(['C-8', 'C-7', 'C-6', 'C-5', 'C-4', 'C-3', 'C-2', 'C-1']);
  expect(cyc9Bar.find('graph-ng-card-sep').some(s => s.textContent === '…')).toBe(false);

  // Branching guard 1: focus 0 has 1 parent P (1), P has 2 parents G1 (2), G2 (3) -> stops at P.
  const branch1 = rig(0, {
    up: { offsets: Uint32Array.of(0, 1, 3, 3, 3), targets: Uint32Array.of(1, 2, 3) },
    name: n => ['Focus', 'P', 'G1', 'G2'][n]!,
  });
  const branch1Bar = branch1.root.find('graph-ng-card-parents')[0]!;
  expect(branch1Bar.children.map(c => c.textContent)).toEqual(['Parent', 'P']);
  expect(branch1Bar.find('graph-ng-card-sep')).toHaveLength(0);
  expect(branch1Bar.tag('button')[0]!.attrs['aria-label']).toBe('Parent: P');

  // Branching guard 2: focus 0 -> P (1) -> G (2), G has 2 parents GG1 (3), GG2 (4) -> shows G › P and stops at G.
  const branch2 = rig(0, {
    up: { offsets: Uint32Array.of(0, 1, 2, 4, 4, 4), targets: Uint32Array.of(1, 2, 3, 4) },
    name: n => ['Focus', 'P', 'G', 'GG1', 'GG2'][n]!,
  });
  const branch2Bar = branch2.root.find('graph-ng-card-parents')[0]!;
  expect(branch2Bar.children.map(c => c.textContent)).toEqual(['Ancestors', 'G', '›', 'P']);
  expect(branch2Bar.tag('button').map(b => b.attrs['aria-label'])).toEqual(['Ancestor: G', 'Parent: P']);

  // Multi-parent focus node (>1 direct parents) stays on flat Parents row with no › separators even if a parent has a single parent.
  const multi = rig(0, {
    up: { offsets: Uint32Array.of(0, 2, 3, 3, 3), targets: Uint32Array.of(1, 2, 3) },
    name: n => ['Focus', 'P1', 'P2', 'GP'][n]!,
  });
  const multiBar = multi.root.find('graph-ng-card-parents')[0]!;
  expect(multiBar.children.map(c => c.textContent)).toEqual(['Parents', 'P1', 'P2']);
  expect(multiBar.find('graph-ng-card-sep')).toHaveLength(0);
  expect(multiBar.tag('button').map(b => b.attrs['aria-label'])).toEqual(['Parent: P1', 'Parent: P2']);
});

test('card children section: singular and plural labels, cues, travel, hidden children, empty cards, and collapsed hubs', () => {
  expect(rig(2, { down: undefined }).root.find('graph-ng-card-children')).toHaveLength(0);

  // Node 0 has 1 child (1); node 1 has 2 children (2 visible, 3 hidden); node 2 has 0 children.
  const names = ['Root', 'Mid', 'Visible-child', 'Filtered-child-with-a-very-long-name-exceeding-36'];
  const down = { offsets: Uint32Array.of(0, 1, 3, 3, 3), targets: Uint32Array.of(1, 2, 3) };
  const travels: number[] = [], cues: number[] = [];
  let card!: ConnectionCard;
  const host: CardHost = {
    name: n => names[n]!, color: () => 'red',
    groups: () => ({ groups: [{ type: 'links', out: true, nodes: [1] }], direct: 1 }),
    down, visible: n => n !== 3, isolated: () => false, act() {},
    travel: n => { travels.push(n); card.show(n); },
    cue: n => cues.push(n),
    close() {},
  };
  const root = new El('div');
  card = new ConnectionCard(root as unknown as HTMLElement, host);
  card.show(0);

  // Single child: singular heading, clickable button with hover/focus cues and travel.
  const singleBar = root.find('graph-ng-card-children')[0]!;
  expect(singleBar.children.map(c => c.textContent)).toEqual(['Child', 'Mid']);
  const singleBtn = singleBar.tag('button')[0]!;
  expect(singleBtn.className).toBe('graph-ng-card-parent');
  expect(singleBtn.attrs['aria-label']).toBe('Child: Mid');
  expect(singleBtn.title).toBe('Mid');
  cues.length = 0;
  singleBtn.onmouseenter!(); singleBtn.onmouseleave!(); singleBtn.focus(); singleBtn.onblur!();
  expect(cues).toEqual([1, -1, 1, -1]);
  singleBtn.click();
  expect(travels).toEqual([1]);
  expect(card.node).toBe(1);

  // Multiple children with mixed visibility: Children heading, 1 visible button, 1 non-clickable (hidden) span.
  const multiBar = root.find('graph-ng-card-children')[0]!;
  expect(multiBar.children[0]!.textContent).toBe('Children');
  expect(multiBar.tag('button')).toHaveLength(1);
  const visChild = multiBar.tag('button')[0]!;
  expect(visChild.textContent).toBe('Visible-child');
  expect(visChild.attrs['aria-label']).toBe('Child: Visible-child');
  const hiddenChild = multiBar.find('graph-ng-card-parent is-hidden')[0]!;
  expect(hiddenChild.tagName).toBe('span');
  expect(hiddenChild.textContent.endsWith(' (hidden)')).toBe(true);
  expect(hiddenChild.textContent).toContain('…');
  expect(Array.from(hiddenChild.textContent.slice(0, -' (hidden)'.length)).length).toBe(36);
  expect(hiddenChild.title).toBe(names[3]! + ' (hidden)');
  expect(hiddenChild.onclick).toBeUndefined();
  expect(hiddenChild.attrs['aria-label']).toBeUndefined();
  cues.length = 0; travels.length = 0;
  hiddenChild.click(); hiddenChild.focus();
  expect(cues).toEqual([]); expect(travels).toEqual([]);

  // Travelling to leaf node 2 omits the children bar.
  visChild.click();
  expect(travels).toEqual([2]);
  expect(root.find('graph-ng-card-children')).toHaveLength(0);

  // Parent node with 0 web edges (direct === 0) still renders Children above primary actions.
  const emptyDown = { offsets: Uint32Array.of(0, 2, 2, 2), targets: Uint32Array.of(1, 2) };
  const empty = rig(0, { down: emptyDown, name: n => n ? `Sub-${n}` : 'Container', groups: () => ({ groups: [], direct: 0 }) });
  expect(empty.root.find('graph-ng-card-empty')).toHaveLength(1);
  expect(empty.root.find('graph-ng-navigator')).toHaveLength(0);
  const emptyChildren = empty.root.find('graph-ng-card-children')[0]!;
  expect(empty.root.children.indexOf(emptyChildren)).toBeLessThan(empty.root.children.indexOf(empty.root.find('graph-ng-card-primary')[0]!));
  expect(emptyChildren.children[0]!.textContent).toBe('Children');
  expect(emptyChildren.tag('button').map(b => b.textContent)).toEqual(['Sub-1', 'Sub-2']);
  emptyChildren.tag('button')[1]!.click();
  expect(empty.calls).toEqual(['travel 2']);

  // Collapsed 120-connection hub still renders Children above the navigator.
  const hubOffsets = new Uint32Array(122).fill(2);
  hubOffsets[0] = 0;
  const hub = rig(120, { down: { offsets: hubOffsets, targets: Uint32Array.of(7, 42) } });
  expect(hub.rows()).toHaveLength(0);
  expect(hub.list.find('graph-ng-connection-group').every(g => g.attrs['aria-expanded'] === 'false')).toBe(true);
  const hubChildren = hub.root.find('graph-ng-card-children')[0]!;
  expect(hub.root.children.indexOf(hubChildren)).toBeLessThan(hub.root.children.indexOf(hub.root.find('graph-ng-navigator')[0]!));
  expect(hubChildren.tag('button').map(b => b.textContent)).toEqual(['ID-7', 'ID-42']);
  hubChildren.tag('button')[0]!.click();
  expect(hub.calls).toEqual(['travel 7']);
});

test('card children section paginates in batches of 50 with focus preservation, scroll retention, and reset on node switch', () => {
  // Nodes 0 and 61 each have 60 children (1..60): 8 initially + Show 50 more -> 58 + Show 2 more -> all 60.
  const sixty = Array.from({ length: 60 }, (_, i) => i + 1);
  const targets = Uint32Array.from([...sixty, ...sixty]);
  const offsets = new Uint32Array(63);
  offsets.fill(60, 1, 62);
  offsets[62] = 120;
  const r = rig(0, { down: { offsets, targets }, name: n => n === 0 || n === 61 ? `Parent-${n}` : `Child-${n}` });

  const bar0 = r.root.find('graph-ng-card-children')[0]!;
  expect(bar0.children[0]!.textContent).toBe('Children');
  expect(bar0.tag('button').map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Child-${i + 1}`), 'Show 50 more']);
  const more1 = bar0.tag('button').at(-1)!;
  expect(more1.attrs['aria-label']).toBe('Show more children');

  // First click reveals 58 children + Show 2 more, focuses Child-9, and preserves scrollTop.
  r.root.scrollTop = 55;
  more1.focus();
  more1.click();
  const bar1 = r.root.find('graph-ng-card-children')[0]!;
  const btns1 = bar1.tag('button');
  expect(btns1.map(b => b.textContent)).toEqual([...Array.from({ length: 58 }, (_, i) => `Child-${i + 1}`), 'Show 2 more']);
  expect(El.active).toBe(btns1[8]!);
  expect(El.active!.textContent).toBe('Child-9');
  expect(r.root.scrollTop).toBe(55);

  // Second click reveals all 60 children, removes Show more, and focuses Child-59.
  const more2 = btns1.at(-1)!;
  more2.focus();
  more2.click();
  const bar2 = r.root.find('graph-ng-card-children')[0]!;
  const btns2 = bar2.tag('button');
  expect(btns2.map(b => b.textContent)).toEqual(Array.from({ length: 60 }, (_, i) => `Child-${i + 1}`));
  expect(btns2.some(b => b.textContent.includes('Show '))).toBe(false);
  expect(El.active).toBe(btns2[58]!);
  expect(El.active!.textContent).toBe('Child-59');
  expect(r.root.scrollTop).toBe(55);

  // Switching to another node resets the child limit back to 8.
  r.card.show(61);
  expect(r.root.find('graph-ng-card-children')[0]!.tag('button').map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Child-${i + 1}`), 'Show 50 more']);
  r.card.show(0);
  expect(r.root.find('graph-ng-card-children')[0]!.tag('button').map(b => b.textContent)).toEqual([...Array.from({ length: 8 }, (_, i) => `Child-${i + 1}`), 'Show 50 more']);

  // Focus fallback when all newly revealed children are hidden: focuses the last visible button.
  const tenTargets = Uint32Array.from({ length: 10 }, (_, i) => i + 1);
  const tenOffsets = new Uint32Array(12).fill(10);
  tenOffsets[0] = 0;
  const tailHidden = rig(0, {
    down: { offsets: tenOffsets, targets: tenTargets },
    name: n => n ? `Child-${n}` : 'Root',
    visible: n => n <= 8,
  });
  const thMore = tailHidden.root.find('graph-ng-card-children')[0]!.tag('button').at(-1)!;
  expect(thMore.textContent).toBe('Show 2 more');
  thMore.focus();
  thMore.click();
  const thBar = tailHidden.root.find('graph-ng-card-children')[0]!;
  expect(thBar.tag('button')).toHaveLength(8);
  expect(thBar.find('graph-ng-card-parent is-hidden')).toHaveLength(2);
  expect(El.active).toBe(thBar.tag('button')[7]!);
  expect(El.active!.textContent).toBe('Child-8');
});

test('card hierarchy bounds-checks short down.offsets and keeps ancestor breadcrumbs and children chips text-only', () => {
  const shortDown = rig(2, { down: { offsets: Uint32Array.of(0, 1), targets: Uint32Array.of(0) } });
  shortDown.card.show(1);
  expect(shortDown.root.find('graph-ng-card-children')).toHaveLength(0);

  // Focus 0 has ancestor chain 0 -> 1 (visible) -> 2 (hidden) -> 3 (visible) and children 4 (visible), 5 (hidden).
  const payload = '<img src=x onerror=alert(1)>';
  const r = rig(0, {
    up: { offsets: Uint32Array.of(0, 1, 2, 3, 3, 3, 3), targets: Uint32Array.of(1, 2, 3) },
    down: { offsets: Uint32Array.of(0, 2, 2, 2, 2, 2, 2), targets: Uint32Array.of(4, 5) },
    name: n => n ? payload : 'Anchor',
    visible: id => id !== 2 && id !== 5,
  });

  const upBar = r.root.find('graph-ng-card-parents')[0]!;
  expect(upBar.tag('img')).toHaveLength(0);
  const upBtns = upBar.tag('button');
  expect(upBtns).toHaveLength(2);
  expect(upBtns[0]!.children).toHaveLength(0);
  expect(upBtns[0]!.text).toBe(payload);
  expect(upBtns[0]!.title).toBe(payload);
  expect(upBtns[0]!.attrs['aria-label']).toBe('Ancestor: ' + payload);
  expect(upBtns[1]!.children).toHaveLength(0);
  expect(upBtns[1]!.text).toBe(payload);
  expect(upBtns[1]!.title).toBe(payload);
  expect(upBtns[1]!.attrs['aria-label']).toBe('Parent: ' + payload);
  const hiddenAncestor = upBar.find('graph-ng-card-parent is-hidden')[0]!;
  expect(hiddenAncestor.children).toHaveLength(0);
  expect(hiddenAncestor.text).toBe(payload + ' (hidden)');
  expect(hiddenAncestor.title).toBe(payload + ' (hidden)');

  const downBar = r.root.find('graph-ng-card-children')[0]!;
  expect(downBar.tag('img')).toHaveLength(0);
  const downBtns = downBar.tag('button');
  expect(downBtns).toHaveLength(1);
  expect(downBtns[0]!.children).toHaveLength(0);
  expect(downBtns[0]!.text).toBe(payload);
  expect(downBtns[0]!.title).toBe(payload);
  expect(downBtns[0]!.attrs['aria-label']).toBe('Child: ' + payload);
  const hiddenChild = downBar.find('graph-ng-card-parent is-hidden')[0]!;
  expect(hiddenChild.children).toHaveLength(0);
  expect(hiddenChild.text).toBe(payload + ' (hidden)');
  expect(hiddenChild.title).toBe(payload + ' (hidden)');
});
