import { plural } from './graph-information';
import { middleTruncate } from './label-layout';
import type { Visuals } from './settings';
import { setIcon } from 'obsidian';
import { disclosure, disclosureBody, panelHelp } from './panel-help';
import type { RenderProjection } from './render-projection';
/** Incident-edge CSR (`incidentEdges`): per node, every edge row touching it. */
export interface Incidence { offsets: Uint32Array; edges: Uint32Array }
type Columns = Pick<RenderProjection, 'source' | 'target' | 'type' | 'types' | 'carrier' | 'carrierNodes' | 'rule'>;
type On = (edge: number) => boolean;
/** One relationship type in one direction, relative to the focus. */
export interface ConnectionGroup { type: string; out: boolean; nodes: number[] }
/** Cross owned legs only along a directed source → carrier → target path (or its reverse).
 * Trace parallel near legs, but inspect a carrier’s fan-out only once per direction. */
function neighbours(u: number, inc: Incidence, p: Columns, on: On, vis: ArrayLike<number> | undefined, visit: (edge: number, node: number, dot: boolean) => void, scan = () => true, trace?: (edge: number) => void) {
  const own = (e: number, c: number) => !!p.carrierNodes[c] && p.carrier[e]! + 1 === p.carrierNodes[c];
  const other = (e: number, a: number) => p.source[e] === a ? p.target[e]! : p.source[e]!;
  // One representative near leg per actual rule. Flat number map when no multi-rule column exists.
  const hasRule = !!p.rule;
  let carriers: Map<number, number | Map<number, number>> | undefined;
  for (let j = inc.offsets[u]!; j < inc.offsets[u + 1]!; j++) {
    if (!scan()) return;
    const e = inc.edges[j]!, v = other(e, u);
    if (!on(e) || vis && !vis[v] || v === u) continue;
    trace?.(e);
    if (!own(e, v)) { visit(e, v, false); continue; }
    const key = 2 * v + Number(p.target[e] === v);
    if (!hasRule) {
      if (!(carriers ??= new Map()).has(key)) { carriers.set(key, e); visit(e, v, true); }
    } else {
      const rule = p.rule![e] ?? 0;
      let near = (carriers ??= new Map()).get(key) as Map<number, number> | undefined;
      if (!near) carriers.set(key, near = new Map());
      if (!near.has(rule)) { near.set(rule, e); visit(e, v, true); }
    }
  }
  if (!carriers) return;
  for (const [key, near] of carriers) {
    const v = Math.floor(key / 2), out = key % 2;
    for (let k = inc.offsets[v]!; k < inc.offsets[v + 1]!; k++) {
      if (!scan()) return;
      const f = inc.edges[k]!;
      if ((out ? p.source[f] : p.target[f]) !== v || !on(f) || !own(f, v)) continue;
      const e = hasRule ? (near as Map<number, number>).get(p.rule![f] ?? 0) : near as number, w = out ? p.target[f]! : p.source[f]!;
      if (e !== undefined && w !== u && (!vis || vis[w])) { trace?.(f); visit(e, w, false); }
    }
  }
}
/** Direct connections of `focus`, grouped by relationship type and direction. Groups run largest
 * first, then by type name, outgoing before incoming; rows follow `order`. O(degree log degree). */
export function connectionGroups(focus: number, inc: Incidence, p: Columns, on: On, vis: ArrayLike<number>, order: (a: number, b: number) => number) {
  const groups = new Map<string, ConnectionGroup & { seen: Set<number> }>(), all = new Set<number>();
  if (focus >= 0 && vis[focus]) neighbours(focus, inc, p, on, vis, (e, w, dot) => {
    if (dot) return;
    const out = p.source[e] === focus, type = p.types[p.type[e]!] ?? '', key = +out + type;
    let g = groups.get(key); if (!g) groups.set(key, g = { type, out, nodes: [], seen: new Set() });
    if (!g.seen.has(w)) { g.seen.add(w); g.nodes.push(w); } all.add(w);
  });
  const list = [...groups.values()].map(({ type, out, nodes }) => ({ type, out, nodes: nodes.sort(order) }));
  // A scoped zero needs an existence check against the same eligible neighbour semantics,
  // without the view mask. Stop at the first non-carrier row; no second ranking or full mask.
  let hidden = false;
  if (!all.size && focus >= 0) neighbours(focus, inc, p, () => true, undefined, (_, __, dot) => { if (!dot) hidden = true; }, () => !hidden);
  return { ...(hidden ? { hidden: true } : {}), groups: list.sort((a, b) => b.nodes.length - a.nodes.length || a.type.localeCompare(b.type) || +b.out - +a.out), direct: all.size };
}
/** Undirected semantic hops: owned relationship-note dots are transparent but retained.
 * Work is bounded by incident rows, including carrier fan-out. `truncated` is never silent. */
export function reach(focus: number, inc: Incidence, p: Columns, on: On, vis: ArrayLike<number>, hops: number, budget = 200000, consume = () => budget-- > 0, trace?: (edge: number) => void, interior?: Set<number>) {
  const nodes = new Set<number>(); let direct = 0, second = 0, truncated = false;
  if (focus < 0 || !vis[focus]) return { nodes, direct, second, truncated };
  nodes.add(focus); let wave = [focus];
  const scan = () => consume() || (truncated = true, false);
  for (let h = 0; h < hops && wave.length && !truncated; h++) {
    const next: number[] = [];
    for (const u of wave) {
      neighbours(u, inc, p, on, vis, (_, w, dot) => {
        if (nodes.has(w)) return;
        nodes.add(w); if (!dot) { next.push(w); if (h === 0) direct++; else second++; }
      }, scan, trace);
      if (truncated) break;
      interior?.add(u);
    }
    wave = next;
  }
  return { nodes, direct, second, truncated };
}
/** One mask authority: base ego network, then explicit one-hop expansions in visit order.
 * Filter changes cannot retain an expansion disconnected from the anchor. Frontier counts are
 * distinct hidden neighbours, not parallel edges; excluded nodes/types never count. A `shown` note
 * (a travel target) joins alone, with the relationship-note dot that links it, only while it is
 * adjacent to the region: travel reveals its target, never the traveller's other neighbours. */
export function neighbourhood(focus: number, hops: number, expanded: Set<number>, inc: Incidence, p: Columns, on: On, base: Uint8Array, shown: Iterable<number> = []) {
  let budget = 200000; const scan = () => budget-- > 0, edges = new Set<number>(), trace = (e: number) => { edges.add(e); };
  const interior = new Set<number>();
  const result = reach(focus, inc, p, on, base, hops, 0, scan, trace, interior), mask = new Uint8Array(base.length), frontier = new Map<number, number>();
  // Fixpoint: an expansion may hang off a travel target and a target off an expansion.
  const todo = new Set(expanded); let size = 0;
  while (size < result.nodes.size) {
    size = result.nodes.size;
    for (const n of todo) if (result.nodes.has(n)) {
      todo.delete(n); const more = reach(n, inc, p, on, base, 1, 0, scan, trace, interior); for (const v of more.nodes) result.nodes.add(v);
      result.truncated ||= more.truncated;
    }
    for (const t of shown) if (base[t] && !result.nodes.has(t)) {
      const dots = new Map<number, number>();
      neighbours(t, inc, p, on, base, (e, w, dot) => { if (dot) dots.set(e, w); else if (result.nodes.has(w)) { result.nodes.add(t); if (dots.has(e)) result.nodes.add(dots.get(e)!); } }, scan, trace);
    }
  }
  for (const n of result.nodes) mask[n] = 1;
  const hidden = new Set<number>();
  for (const n of result.nodes) {
    if (interior.has(n)) continue;
    hidden.clear();
    neighbours(n, inc, p, on, base, (_, w, dot) => { if (!dot && !mask[w]) hidden.add(w); }, scan);
    if (budget < 0) { result.truncated = true; break; }
    if (hidden.size) frontier.set(n, hidden.size);
  }
  // Edges are traversed connection legs, not the induced subgraph between all kept notes.
  return { mask, edges, frontier, partial: result.truncated };
}
/** Back/forward history of visited notes; a new visit drops the forward branch. */
export class NavHistory {
  items: number[] = [];
  at = -1;
  constructor(private max = 32) {}
  visit(n: number) {
    if (this.items[this.at] === n) return;
    this.items.splice(this.at + 1); this.items.push(n);
    if (this.items.length > this.max) this.items.shift();
    this.at = this.items.length - 1;
  }
  /** Move by `step` (-1 back, 1 forward); undefined at either end. */
  go(step: number) { const i = this.at + step; if (i < 0 || i >= this.items.length) return undefined; this.at = i; return this.items[i]; }
  /** Drop unavailable targets without moving away from the current history entry. */
  retain(available: (n: number) => boolean) {
    const before = this.items.slice(0, this.at + 1).filter(available).length;
    this.items = this.items.filter(available); this.at = before - 1;
  }
  clear() { this.items = []; this.at = -1; }
}
/** Views narrower than this show the card as a bottom sheet instead of a docked side panel. */
export const SHEET_WIDTH = 720;
/** The card's rectangle [x, y, w, h] in a width×height view whose right `right` px are covered (the
 * graph tools panel): docked to the top-right edge of the remaining room (a fixed side panel that
 * never follows the camera), or a bottom sheet across that room (`sheetCard`). */
export function dockCard(width: number, height: number, w: number, h: number, m = 8, right = 0, placement: Visuals['cardPlacement'] = 'auto'): [number, number, number, number] {
  const room = width - right;
  return sheetCard(width, right, placement) ? [0, height - h, room, h] : [Math.max(m, room - m - w), m, w, h];
}
/** Room beside the tools panel for the docked card: its 320 px CSS width plus both 8 px margins. */
export const DOCK_ROOM = 336;
/** Bottom sheet when the view is narrow, or when the tools panel leaves no room for the docked card. */
export const sheetCard = (width: number, right = 0, placement: Visuals['cardPlacement'] = 'auto') => placement === 'sheet' || right > 0 && width - right - 320 < Math.max(420, width * .45) || width - right < (placement === 'side' ? DOCK_ROOM : SHEET_WIDTH);
export type CardAction = 'open' | 'tab' | 'split' | 'focus' | 'isolate' | 'lens' | 'copy' | 'expand';
export interface CardHost {
  name(n: number): string;
  color(n: number): string;
  /** Optional presentation metadata, never an identity or topology authority. */
  title?(n: number): string;
  path?(n: number): string;
  up?: RenderProjection['up'];
  /** Reverse hierarchy children CSR, built once per projection on the render side. */
  down?: RenderProjection['up'];
  /** Whether a note is visible under the active view/filter (false when filtered out). */
  visible?(n: number): boolean;
  relationship?(n: number): { name: string; type: string } | undefined;
  group?(n: number): { key: number; label: string };
  groups(n: number): { groups: ConnectionGroup[]; direct: number; hidden?: boolean };
  isolated(): boolean;
  frontier?(n: number): number;
  /** Whether the connection rings is open on this note; hosts without a lens omit it (no Lens action). */
  lensed?(n: number): boolean;
  act(action: CardAction, n: number): void;
  /** Check before mutating history while the host suppresses semantic navigation. */
  canTravel?(): boolean;
  travel(n: number): void;
  cue(n: number): void;
  /** Hubs only: light just these open sections' notes (undefined restores the whole hub), plus
   * neighbours of neighbours for the notes in `second`. Presentation state, never topology. */
  disclose?(n: number, open: number[] | undefined, second: number[]): void;
  close(): void;
}
const ROWS = 50;
/** Find-box debounce: one repaint per pause in typing, not per keystroke. */
export const NAV_DEBOUNCE_MS = 80;
/** `title` and `search` are filled on first use and live as long as the entry (one card build). */
interface ConnectionEntry { node: number; name: string; label: string; kin?: string; relations: string[]; title?: string; search?: string }
interface NavigatorSection { key: number; label: string; entries: ConnectionEntry[] }
/** One row per connected note, under its declared group; retain all relationship directions.
 * Titles are not fetched here: only rows that are drawn or searched ask for one (`entryTitle`). */
export function navigatorSections(groups: ConnectionGroup[], host: Pick<CardHost, 'name' | 'group' | 'up'>, focus = -1): NavigatorSection[] {
  const sections = new Map<number, NavigatorSection>(), notes = new Map<number, ConnectionEntry>();
  const up = host.up, parents = up && new Set(up.targets.subarray(up.offsets[focus], up.offsets[focus + 1]));
  for (const g of groups) for (const node of g.nodes) {
    let row = notes.get(node);
    if (!row) {
      const group = host.group?.(node) ?? { key: -1, label: 'Ungrouped' };
      let section = sections.get(group.key);
      if (!section) sections.set(group.key, section = { ...group, entries: [] });
      const parent = parents?.has(node), child = up?.targets.subarray(up.offsets[node], up.offsets[node + 1]).includes(focus);
      const kin = parent ? child ? 'Parent, Child' : 'Parent' : child ? 'Child' : undefined;
      notes.set(node, row = { node, kin, name: host.name(node), label: group.label, relations: [] }); section.entries.push(row);
    }
    const relation = `${g.out ? '→' : '←'} ${g.type || 'relationship'}`;
    if (!row.relations.includes(relation)) row.relations.push(relation);
  }
  return [...sections.values()].sort((a, b) => b.entries.length - a.entries.length || a.label.localeCompare(b.label) || a.key - b.key);
}
/** The bounded display title, fetched once per entry. */
export const entryTitle = (e: ConnectionEntry, host: Pick<CardHost, 'title'>) => e.title ??= host.title?.(e.node)?.trim().slice(0, 256) || e.name;
/** Every entry matching all query terms, flat and in section order. */
export function filterConnections(sections: NavigatorSection[], query: string, title: (e: ConnectionEntry) => string) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean), all = sections.flatMap(s => s.entries);
  return terms.length ? all.filter(r => terms.every(t => (r.search ??= [r.label, title(r), r.name, r.kin, ...r.relations].join(' ').toLocaleLowerCase()).includes(t))) : all;
}
let navigatorId = 0;
export const el = (tag: string, text = '', cls = '') => Object.assign(document.createElement(tag), { textContent: text, className: cls });
export const button = (text: string, label: string, run: () => void, cls = '') => { const b = el('button', text, cls) as HTMLButtonElement; b.setAttribute('aria-label', label); b.onclick = run; return b; };
/** An icon button (Obsidian `setIcon`), with an optional visible label beside the icon. */
export const iconButton = (icon: string, label: string, run: () => void, text = '', cls = 'graph-ng-card-nav') => {
  const b = button('', label, run, cls); setIcon(b.appendChild(el('span', '', 'graph-ng-card-icon')), icon);
  if (text) b.append(el('span', text)); else b.title = label;
  return b;
};
/** The X close control: an icon with the accessible name "Close", never a visible "Close" label. */
export const closeButton = (run: () => void) => iconButton('x', 'Close', run);
/** The connection navigator: header with counts, actions, and the grouped Connections list.
 * Text-only: note names are untrusted and only ever set through textContent. */
export class ConnectionCard {
  node = -1;
  readonly history = new NavHistory();
  rows: HTMLElement[] = [];
  /** Measured [width, height], cleared on every render; the host re-measures once. */
  size?: [number, number];
  private navSections: NavigatorSection[] = [];
  private navQuery = '';
  private navOpen = new Set<number>();
  /** Search results shown, in pages of ROWS. */
  private navShown = ROWS;
  private navTimer?: ReturnType<typeof setTimeout>;
  private navPages = new Map<number, number>();
  /** Open sections whose neighbours of neighbours are lit on the graph. */
  private navSecond = new Set<number>();
  private navGroupLimit = 100;
  private navList?: HTMLElement;
  private navInput?: HTMLInputElement;
  private navStatus?: HTMLElement;
  private navId = `graph-ng-connections-${++navigatorId}`;
  #moving = false;
  #upLimit = 8;
  #downLimit = 8;
  private lensToggle?: HTMLElement;
  #more?: HTMLDetailsElement;
  #host: CardHost;
  constructor(readonly root: HTMLElement, host: CardHost) { this.#host = host; }
  show(n: number) {
    if (n !== this.node) { this.setQuery(''); this.navOpen.clear(); this.navPages.clear(); this.navSecond.clear(); this.navGroupLimit = 100; this.navSections = []; this.#upLimit = this.#downLimit = 8; }
    this.node = n; if (!this.#moving) this.history.visit(n); this.render();
  }
  /** Closing keeps the visit history (the breadcrumb outlives the card); the renderer clears it on a view change. */
  hide() { this.setQuery(this.navQuery); if (this.node >= 0) this.#host.disclose?.(this.node, undefined, []); this.node = -1; this.rows = []; this.size = undefined; this.lensToggle = this.#more = undefined; this.navList = this.navInput = this.navStatus = undefined; this.navSections = []; this.root.textContent = ''; this.root.removeAttribute?.('aria-label'); }
  /** Back (-1) or forward (1) through visited notes, also from a closed card (the breadcrumb). */
  step(step: number) {
    if (this.#host.canTravel?.() === false) return true; // Consume the shortcut; do not fall through to directional selection.
    const n = this.history.go(step); if (n === undefined) return false;
    this.#moving = true; try { this.go(n); } finally { this.#moving = false; }
    return true;
  }
  /** Travel, keeping keyboard focus inside the card when it was there. */
  private go(n: number) {
    const kept = this.root.contains(document.activeElement); this.#host.travel(n);
    if (kept) (this.rows[0] ?? this.root.querySelector('button'))?.focus();
  }
  render() {
    const n = this.node, h = this.#host, c = this.root, name = h.name(n), { groups, direct, hidden: scopedEmpty } = h.groups(n);
    const before = this.navSections, initial = !before.length; this.navSections = navigatorSections(groups, h, n);
    if (this.navTimer !== undefined) this.setQuery(this.navInput!.value); // typing still pending survives the rebuild
    // Section keys are group codes: after a regroup a code may name another group, so drop open/closed/page state
    // for any key whose group label changed or vanished (the graph would otherwise light the wrong section).
    const labels = new Map(this.navSections.map(s => [s.key, s.label]));
    for (const s of before) if (labels.get(s.key) !== s.label) for (const state of [this.navOpen, this.navSecond, this.navPages]) state.delete(s.key);
    c.textContent = ''; this.rows = []; this.size = undefined; c.setAttribute('role', 'region'); c.setAttribute('aria-label', 'Connections of ' + name);
    // Header: the note name, then back, forward and close as icon buttons.
    const head = c.appendChild(el('div', '', 'graph-ng-card-head')), { items, at } = this.history;
    const title = head.appendChild(el('strong', middleTruncate(name, 30), 'graph-ng-card-title')); title.setAttribute('aria-live', 'polite'); title.title = name;
    const back = head.appendChild(iconButton('chevron-left', 'Back', () => this.step(-1))), forward = head.appendChild(iconButton('chevron-right', 'Forward', () => this.step(1)));
    back.disabled = at <= 0; forward.disabled = at >= items.length - 1;
    const fold = head.appendChild(iconButton('chevron-down', 'Expand connections', () => { c.dataset.folded = String(c.dataset.folded !== 'true'); fold.setAttribute('aria-expanded', String(c.dataset.folded !== 'true')); this.size = undefined; h.cue(-1); }, '', 'graph-ng-card-nav graph-ng-card-fold'));
    fold.setAttribute('aria-expanded', String(c.dataset.folded !== 'true'));
    head.append(closeButton(() => h.close()));
    const path = h.path?.(n);
    if (path) {
      const folder = path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '/', group = h.group?.(n)?.label ?? 'Ungrouped';
      const line = c.appendChild(el('div', '', 'graph-ng-card-identity'));
      const first = folder.split('/', 1)[0], rest = first === group ? folder.slice(first.length + 1) : folder;
      line.title = first === group ? path : `${group}: ${path}`;
      line.append(el('span', group));
      if (rest) line.appendChild(el('span')).append(el('bdi', rest));
    }
    const caption = h.title?.(n)?.trim().slice(0, 256);
    if (caption && caption !== name) c.append(el('div', caption, 'graph-ng-card-caption'));
    const slice = (csr: RenderProjection['up'], id: number) => csr && id >= 0 && id + 1 < csr.offsets.length ? csr.targets.subarray(csr.offsets[id], csr.offsets[id + 1]) : undefined;
    const chip = (bar: HTMLElement, id: number, role: string) => {
      const pName = h.name(id), short = middleTruncate(pName, 36), shown = !h.visible || h.visible(id), suf = shown ? '' : ' (hidden)';
      const item = bar.appendChild(shown ? button(short, `${role}: ${pName}`, () => this.go(id), 'graph-ng-card-parent') : el('span', short + suf, 'graph-ng-card-parent is-hidden'));
      item.title = pName + suf;
      if (shown) { item.onmouseenter = item.onfocus = () => h.cue(id); item.onmouseleave = item.onblur = () => h.cue(-1); }
    };
    const btns = (box: Element | null) => Array.from(box?.children ?? []).filter(x => (x as HTMLElement).onclick) as HTMLElement[];
    const chipBar = (cls: string, heading: string, list: Uint32Array, limit: number, role: string, grow: () => void) => {
      const bar = c.appendChild(el('div', '', cls)); bar.append(el('span', heading));
      for (const id of list.subarray(0, limit)) chip(bar, id, role);
      if (list.length > limit) bar.append(button(`Show ${Math.min(ROWS, list.length - limit)} more`, `Show more ${heading.toLowerCase()}`, () => {
        const scroll = c.scrollTop, at = btns(bar).length - 1;
        grow(); this.render(); c.scrollTop = scroll;
        const next = btns(c.querySelector('.' + cls)); (next[at] ?? next[at - 1])?.focus();
      }, 'graph-ng-card-parent'));
    };
    const parents = slice(h.up, n);
    if (parents?.length === 1) {
      // Single-parent breadcrumb: walk up at most 8 hops while every hop has a single parent.
      const chain: number[] = [], seen = new Set([n]);
      let cur = n;
      for (let d = 0, p; d < 8 && (p = slice(h.up, cur))?.length === 1 && !seen.has(p![0]!); d++) { seen.add(cur = p![0]!); chain.push(cur); }
      if (chain.length) {
        const bar = c.appendChild(el('div', '', 'graph-ng-card-parents')), sep = (t: string) => bar.appendChild(el('span', t, 'graph-ng-card-sep')).setAttribute('aria-hidden', 'true');
        bar.append(el('span', chain.length > 1 ? 'Ancestors' : 'Parent'));
        if (chain.length === 8 && slice(h.up, cur)?.some(p => !seen.has(p))) sep('…');
        chain.reverse().forEach((id, i) => { if (i) sep('›'); chip(bar, id, i === chain.length - 1 ? 'Parent' : 'Ancestor'); });
      }
    } else if (parents?.length) chipBar('graph-ng-card-parents', 'Parents', parents, this.#upLimit, 'Parent', () => { this.#upLimit += ROWS; });
    const children = slice(h.down, n);
    if (children?.length) chipBar('graph-ng-card-children', children.length > 1 ? 'Children' : 'Child', children, this.#downLimit, 'Child', () => { this.#downLimit += ROWS; });
    const act = (a: CardAction) => () => { h.act(a, n); if (a === 'isolate') (c.querySelector<HTMLElement>('.graph-ng-isolate-toggle') ?? c.querySelector<HTMLElement>('.mod-cta'))?.focus(); }, primary = c.appendChild(el('div', '', 'graph-ng-card-primary'));
    primary.append(button('Open note', 'Open ' + name, act('open'), 'mod-cta'));
    const hidden = h.frontier?.(n) ?? 0;
    if (direct || h.isolated()) primary.append(button(h.isolated() ? 'Show all notes' : 'Show only connections', h.isolated() ? 'Show all notes' : 'Show only connections of ' + name, act('isolate'), 'graph-ng-isolate-toggle'));
    if (h.isolated() && hidden) primary.append(button(`Expand ${hidden} hidden neighbours`, `Add ${hidden} hidden neighbours of ${name}`, act('expand')));
    const more = this.#more = c.appendChild(el('details', '', 'graph-ng-card-more')) as HTMLDetailsElement;
    disclosure(more, 'More actions');
    more.ontoggle = () => { this.size = undefined; h.cue(-1); };
    const actions = disclosureBody(more).appendChild(el('div', '', 'graph-ng-card-actions')), tool = (text: string, a: CardAction) => actions.appendChild(button(text, text + ': ' + name, act(a)));
    tool('New tab', 'tab'); tool('Open to the right', 'split'); tool('Focus here', 'focus');
    this.lensToggle = h.lensed ? tool('Connection rings', 'lens') : undefined; this.syncLens();
    tool('Copy link', 'copy');
    if (!direct) {
      const empty = c.appendChild(el('div', scopedEmpty ? 'No connections in this view' : 'No connections', 'graph-ng-card-empty'));
      empty.setAttribute('role', 'status');
      empty.append(el('div', 'Some room properties did not load. This list may be incomplete.', 'graph-ng-room-warning'), el('div', 'Some note properties are not yet verified. This list may be incomplete.', 'graph-ng-room-pending'));
      this.setQuery(''); this.navInput = this.navList = this.navStatus = undefined;
      h.disclose?.(n, undefined, []); h.cue(-1); return;
    }
    const nav = c.appendChild(el('div', '', 'graph-ng-navigator'));
    this.navStatus = nav.appendChild(el('div', '', 'graph-ng-nav-status')); this.navStatus.setAttribute('role', 'status');
    const field = nav.appendChild(el('label', '', 'graph-ng-connection-filter'));
    field.append(el('span', 'Find a connection'));
    const input = this.navInput = field.appendChild(el('input')) as HTMLInputElement;
    input.type = 'search'; input.placeholder = 'Name, ID or group'; input.maxLength = 160; input.value = this.navQuery;
    input.setAttribute('aria-label', 'Filter connections by name, ID, group or relationship'); input.setAttribute('aria-controls', this.navId);
    input.oninput = () => { clearTimeout(this.navTimer); this.navTimer = setTimeout(() => { this.setQuery(input.value); this.paintConnections(); }, NAV_DEBOUNCE_MS); };
    this.navList = nav.appendChild(el('div', '', 'graph-ng-connections')); this.navList.id = this.navId;
    if (initial && (direct <= ROWS || this.navSections.length === 1)) for (const section of this.navSections) this.navOpen.add(section.key);
    this.paintConnections();
  }
  /** Set the query now, dropping any pending debounce; a new query starts at the first page. */
  private setQuery(q: string) {
    clearTimeout(this.navTimer); this.navTimer = undefined;
    if (q !== this.navQuery) this.navShown = ROWS;
    this.navQuery = q; if (this.navInput) this.navInput.value = q;
  }
  #title = (e: ConnectionEntry) => entryTitle(e, this.#host);
  /** One connection button; search results also name the group. */
  #row(entry: ConnectionEntry, flat: boolean) {
    const relation = this.#host.relationship?.(entry.node), title = this.#title(entry);
    const row = button('', '', () => this.go(entry.node), 'graph-ng-connection');
    // A referenced text label avoids Obsidian's aria-label tooltip on the row.
    row.removeAttribute('aria-label'); row.setAttribute('aria-labelledby', `${this.navId}-note-${entry.node}`);
    const swatch = row.appendChild(el('span', '', 'graph-ng-swatch')); swatch.style.background = this.#host.color(entry.node);
    const text = row.appendChild(el('span', '', 'graph-ng-connection-text'));
    const label = text.appendChild(el('span', middleTruncate(title, 72), 'graph-ng-connection-title')); label.title = title;
    label.id = `${this.navId}-note-${entry.node}`;
    const meta = text.appendChild(el('span', '', 'graph-ng-connection-meta'));
    if (flat) meta.append(el('span', entry.label, 'graph-ng-connection-label'));
    if (title !== entry.name) { const id = meta.appendChild(el('span', middleTruncate(entry.name, 40), 'graph-ng-connection-id')); id.title = entry.name; }
    const types = entry.relations.join(', ');
    const detail = meta.appendChild(el('span', entry.kin ? `${entry.kin}, ${types}` : types, 'graph-ng-connection-relation'));
    if (relation) {
      const full = `${relation.name} (${relation.type})`;
      detail.appendChild(el('span', middleTruncate(full, 72), 'graph-ng-endpoints')).title = full;
    }
    detail.id = label.id + '-relation'; row.setAttribute('aria-describedby', detail.id);
    row.onmouseenter = () => this.#host.cue(entry.node); row.onmouseleave = () => this.#host.cue(-1);
    row.onfocus = () => { label.textContent = title; this.size = undefined; this.#host.cue(entry.node); };
    row.onblur = () => { label.textContent = middleTruncate(title, 72); this.size = undefined; this.#host.cue(-1); }; this.rows.push(row);
    return row;
  }
  /** Repaint only results: typing never replaces the input, moves the camera or changes selection.
   * A query shows one flat page of matches; an empty query shows the sections as the user left them. */
  private paintConnections() {
    const list = this.navList!, sections = this.navSections, searching = !!this.navQuery.trim();
    const total = sections.reduce((sum, s) => sum + s.entries.length, 0);
    // A hub with some (not all) sections open lights only those sections on the graph.
    const open = sections.filter(s => this.navOpen.has(s.key)), scoped = total > ROWS && open.length > 0 && open.length < sections.length;
    list.textContent = ''; this.root.scrollTop = 0; this.rows = []; this.size = undefined;
    const repaint = (fn: () => void, focus: () => Element | null | undefined) => { const scroll = this.root.scrollTop; fn(); this.paintConnections(); this.root.scrollTop = scroll; (focus() as HTMLElement | null | undefined)?.focus(); };
    if (searching) {
      const found = filterConnections(sections, this.navQuery, this.#title), shown = this.navShown;
      this.navStatus!.textContent = plural(found.length, 'matching connection');
      if (!found.length) list.append(el('div', 'No matching connections', 'graph-ng-explore-note'));
      for (const entry of found.slice(0, shown)) list.append(this.#row(entry, true));
      if (found.length > shown) list.append(button(`Show ${Math.min(ROWS, found.length - shown)} more`, 'Show more matching connections', () => repaint(() => { this.navShown += ROWS; }, () => this.rows[shown]), 'graph-ng-connection-more'));
    } else {
      this.navStatus!.textContent = `${plural(total, 'direct connection')} in ${plural(sections.length, 'group')}`;
      for (const section of sections.slice(0, this.navGroupLimit)) {
        const { key, label, entries } = section, expanded = this.navOpen.has(key);
        const block = list.appendChild(el('details', '', 'graph-ng-connection-section')) as HTMLDetailsElement; block.open = expanded;
        const toggle = disclosure(block, label, { 'aria-label': `${label}, ${plural(entries.length, 'connection')}` });
        toggle.className = 'graph-ng-connection-group';
        toggle.onclick = e => {
          e.preventDefault();
          repaint(() => { if (expanded) this.navOpen.delete(key); else this.navOpen.add(key); }, () => list.querySelector(`[data-group="${key}"]`));
        };
        toggle.dataset.group = String(key); toggle.setAttribute('aria-expanded', String(expanded)); toggle.setAttribute('aria-controls', `${this.navId}-${key}`);
        toggle.append(el('span', entries.length.toLocaleString(), 'graph-ng-count'));
        const body = disclosureBody(block); body.id = `${this.navId}-${key}`; body.hidden = !expanded;
        if (!expanded) continue;
        if (scoped) {
          const on = this.navSecond.has(key), two = body.appendChild(button('Neighbours of neighbours', `Show neighbours of neighbours for ${label} on the graph`, () => repaint(() => { if (on) this.navSecond.delete(key); else this.navSecond.add(key); }, () => list.querySelector(`[data-second="${key}"]`)), 'graph-ng-section-second'));
          two.dataset.second = String(key); two.setAttribute('aria-pressed', String(on));
        }
        const limit = this.navPages.get(key) ?? ROWS;
        for (const entry of entries.slice(0, limit)) body.append(this.#row(entry, false));
        if (entries.length > limit) body.append(button(`Show ${Math.min(ROWS, entries.length - limit)} more`, `Show more connections in ${label}`, () => {
          const at = this.rows.findIndex(r => body.contains(r)); repaint(() => this.navPages.set(key, limit + ROWS), () => this.rows[at + limit]);
        }, 'graph-ng-connection-more'));
      }
      if (sections.length > this.navGroupLimit) list.append(button('Show more groups', `Show ${Math.min(100, sections.length - this.navGroupLimit)} more groups`, () => {
        const next = sections[this.navGroupLimit]!; repaint(() => { this.navGroupLimit += 100; }, () => list.querySelector(`[data-group="${next.key}"]`));
      }));
    }
    this.#host.disclose?.(this.node, scoped ? open.flatMap(s => s.entries.map(e => e.node)) : undefined, scoped ? open.filter(s => this.navSecond.has(s.key)).flatMap(s => s.entries.map(e => e.node)) : []);
    // Clear any obsolete row cue and schedule the host to remeasure the changed card rectangle.
    this.#host.cue(-1);
  }
  /** Reflect the host's lens state on the Lens action (aria-pressed). */
  syncLens() { if (this.lensToggle && this.node >= 0) this.lensToggle.setAttribute('aria-pressed', String(!!this.#host.lensed?.(this.node))); }
  /** "+N more" opens a predictable navigator destination, not an unbounded flat list. */
  showAll() {
    if (!this.navInput) return;
    this.setQuery(''); this.navPages.clear(); this.navOpen.clear();
    const first = this.navSections[0]; if (first) this.navOpen.add(first.key);
    this.paintConnections(); this.navInput!.focus({ preventScroll: true }); this.root.scrollTop = 0;
  }
  /** Card keys: Escape clears the find box, then closes; Alt+Left/Right go back/forward; Down from the
   * box enters the rows, arrows/Home/End move through them, Up from the first returns; Enter travels. */
  key(e: KeyboardEvent) {
    const inBox = e.target === this.navInput, i = this.rows.indexOf(e.target as HTMLElement), alt = e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
    if (inBox && e.key === 'ArrowDown' && this.rows[0]) this.rows[0].focus();
    // The card's input owns text-editing keys (especially L/R); never forward them to graph actions.
    else if (inBox && e.key !== 'Escape' && !alt) { e.stopPropagation?.(); return true; }
    else if (e.key === 'Escape' && (this.navQuery || this.navInput?.value)) { this.setQuery(''); this.paintConnections(); this.navInput!.focus({ preventScroll: true }); }
    else if (e.key === 'Escape' && this.#more?.open) { this.#more.open = false; this.#more.querySelector('summary')?.focus(); }
    else if (e.key === 'Escape') this.#host.close();
    else if (alt) this.step(e.key === 'ArrowLeft' ? -1 : 1);
    else if (i === 0 && e.key === 'ArrowUp' && this.navInput) this.navInput.focus({ preventScroll: true });
    else if (i >= 0 && e.key === 'Enter') this.rows[i]!.click();
    else {
      const last = this.rows.length - 1, move = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: last }[e.key];
      if (i < 0 || move === undefined) return false;
      this.rows[Math.max(0, Math.min(last, move))]!.focus();
    }
    e.preventDefault(); e.stopPropagation?.(); return true;
  }
}
/** Persistent anchor, exact mask count, explicit reach and a single exit. */
export function isolationBar(bar: HTMLElement, name: string, hops: number, count: number, expanded: number, partial: boolean, badges: number, setHops: (hops: number) => void, clear: () => void) {
  bar.textContent = ''; if (!name) return;
  const head = bar.appendChild(el('div', '', 'graph-ng-card-head'));
  const title = head.appendChild(el('span', `Only connections of ${middleTruncate(name, 36)}`, 'graph-ng-count')); title.title = name; head.append(closeButton(clear));
  title.setAttribute('role', 'status');
  const controls = bar.appendChild(el('div', '', 'graph-ng-reach')); controls.setAttribute('role', 'group'); controls.setAttribute('aria-label', 'Reach');
  panelHelp(controls, 'Reach', 'Steps from the starting note. Changing reach resets expanded branches.' + (badges ? ' Expand a + badge to reveal hidden neighbours.' : ''));
  for (let h = 0; h <= 3; h++) { const b = controls.appendChild(button(String(h), `Reach ${h} hops`, () => setHops(h), 'graph-ng-count')); b.setAttribute('aria-pressed', String(h === hops)); }
  controls.append(el('span', `${count.toLocaleString()} ${count === 1 ? 'note' : 'notes'}`, 'graph-ng-count'));
  const hint = partial ? 'Partial: scan limit reached' : expanded ? 'Expanded beyond reach' : '';
  if (hint) bar.append(el('small', hint));
}
