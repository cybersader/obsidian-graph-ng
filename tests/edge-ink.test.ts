import { test, expect } from 'bun:test';
import './support/obsidian-fixture';
import './support/edge-continuity';
import { readFileSync } from 'node:fs';
import { defaults, validateVisuals, upgradeSettings, EDGE_MODES } from '../src/settings';
import { edgeInk, edgeRanks, overdraw, inkShare, unionAlpha, fadeLength, lengthFade, lineAdmitted, INK, LINES, LENGTH_FADE, type EdgeInk } from '../src/render-effects';
import { devicePerformance } from '../src/performance';
import { DetailRenderer } from '../src/webgl-renderer';
const source = readFileSync(new URL('../src/webgl-renderer.ts', import.meta.url), 'utf8');
const edgeShader = source.match(/const edgeVertex = common \+ glsl`([\s\S]*?)`;/)![1]!;
const visuals = (o: Partial<ReturnType<typeof defaults>['visuals']> = {}) => ({ ...defaults('links').visuals, edgeOpacity: .155, ...o });

test('edge ink samples mean length, the long-line clip and the core area of the drawn web', () => {
  // Two short lines (length 1) and one long line (length 10), endpoints symmetric about the origin.
  const positions = new Float32Array([-1, 0, 0, 0, 1, 0, -5, 0, 5, 0]), source = new Uint32Array([0, 1, 3]), target = new Uint32Array([1, 2, 4]);
  const ink = edgeInk(positions, source, target, () => true), mean = 12 / 3;
  expect(ink.length).toBeCloseTo(mean, 6);
  expect(ink.clipped).toBeCloseTo((1 + 1 + Math.min(10, LENGTH_FADE * mean)) / 3, 6);
  expect(ink.area).toBeCloseTo(Math.PI * (1 + 0 + 0 + 1 + 25 + 25) / 6, 6);
  // Undrawn lines (hidden types, filtered endpoints) do not count; nothing drawn is an empty web.
  expect(edgeInk(positions, source, target, e => e !== 2).length).toBeCloseTo(1, 6);
  expect(edgeInk(positions, source, target, () => false)).toEqual({ length: 0, clipped: 0, area: 0 });
  // Bounded sampling: a large web reads at most `samples` rows.
  let reads = 0; edgeInk(new Float32Array(200), new Uint32Array(100000), new Uint32Array(100000), () => { reads++; return true; }, 512);
  expect(reads).toBeLessThanOrEqual(512);
});

test('density maths: WebGL draws a share of whole lines, so the core keeps about LINES lines per pixel at every zoom', () => {
  const ink: EdgeInk = { length: 40, clipped: 30, area: 1e6 }, v = visuals();
  let previous = Infinity;
  for (const scale of [.05, .2, 1, 4, 16]) {
    const layers = overdraw(ink, 50000, 1, scale);
    expect(layers).toBeCloseTo(50000 * 30 / (1e6 * scale), 9);
    expect(layers).toBeLessThan(previous); previous = layers; // zooming in thins the web as 1 / scale
    const share = inkShare(v, layers);
    if (share < 1) expect(share * layers).toBeCloseTo(LINES, 12); else expect(layers).toBeLessThanOrEqual(LINES);
  }
  // More lines or wider strokes never add ink: the share shrinks in proportion.
  expect(inkShare(v, overdraw(ink, 100000, 1, 1))).toBeCloseTo(inkShare(v, overdraw(ink, 50000, 1, 1)) / 2, 12);
  expect(inkShare(v, overdraw(ink, 50000, 2, 1))).toBeCloseTo(inkShare(v, overdraw(ink, 50000, 1, 1)) / 2, 12);
  // The share does not depend on opacity (opacity sets each line's alpha); off or an empty web keeps every line.
  expect(inkShare(visuals({ edgeOpacity: .4 }), 50)).toBe(inkShare(visuals({ edgeOpacity: .2 }), 50));
  expect(inkShare(visuals({ zoomAdapt: false }), 1e4)).toBe(1); expect(inkShare(v, 0)).toBe(1); expect(overdraw({ length: 0, clipped: 0, area: 0 }, 9, 1, 1)).toBe(0);
});

test('density maths: Canvas union alpha reaches the budgeted core coverage', () => {
  const v = visuals(), budget = INK * v.edgeOpacity;
  for (const layers of [2, 8, 64, 4096]) expect(unionAlpha(v, layers) * (1 - Math.exp(-layers))).toBeCloseTo(1 - Math.exp(-budget), 12);
  expect(unionAlpha(visuals({ zoomAdapt: false }), 64)).toBe(1); expect(unionAlpha(v, .001)).toBe(1);
});

test('length fade: a long line adds no more ink than a typical one, and only while the web is crowded', () => {
  const ink: EdgeInk = { length: 40, clipped: 30, area: 1e6 }, scale = 2, f = fadeLength(visuals(), ink, scale, 5);
  expect(f).toBeCloseTo(LENGTH_FADE * 40 * scale, 9); // screen px of 1.5 mean lines
  for (const length of [1, f / 2, f]) expect(lengthFade(length, f)).toBe(1);
  for (const length of [2 * f, 10 * f, 1000 * f]) expect(lengthFade(length, f) * length).toBeCloseTo(f, 6);
  // Below one layer the fade length grows as 1 / layers: sparse or zoomed-in views keep every line.
  expect(fadeLength(visuals(), ink, scale, .25)).toBeCloseTo(4 * f, 9);
  expect(fadeLength(visuals(), ink, scale, 0)).toBe(Infinity); expect(fadeLength(visuals({ zoomAdapt: false }), ink, scale, 5)).toBe(Infinity);
  expect(lengthFade(0, 1)).toBe(1);
});

// The shader's stable line rank, evaluated in 32-bit unsigned arithmetic like GLSL.
const rankOf = (id: number) => { let k = Math.imul(id, 2654435769) >>> 0; k = (k ^ k >>> 15) >>> 0; k = Math.imul(k, 2246822519) >>> 0; return ((k ^ k >>> 13) >>> 0) >>> 8; };
test('edge shader keeps a stable share of whole context lines; focus tiers fade back to full alpha', () => {
  expect(edgeShader).toContain('float quiet = retained || hot || share * 16777216. >= float((lineRank & 16777215u) + 1u) ? 1. : 0.;');
  const fn = (line: string) => new Function('s', `with (s) { return (${line}); }`) as (s: any) => number;
  const env = { pinned: false, min: Math.min, max: Math.max, mix: (a: number, b: number, t: number) => a + (b - a) * t };
  const share = fn(edgeShader.match(/float share = (.*);/)![1]!.replace(/(\d)u\b/g, '$1')), factor = fn(edgeShader.match(/alpha \*= (.*);/)![1]!.replace(/(\d)u\b/g, '$1'));
  for (const [ink, f, len] of [[.1, 300, 900], [.5, 300, 100], [1, 1e9, 5000]] as const) expect(share({ ...env, inkShare: ink, fadeLength: f, len, lineRank: 0 })).toBeCloseTo(ink * lengthFade(len, f), 12);
  // The kept fraction matches the share; a larger share keeps a superset (zooming in only adds lines).
  const ids = 50000, kept = (s: number) => { const out: number[] = []; for (let i = 0; i < ids; i++) if (s * 16777216 > rankOf(i)) out.push(i); return out; };
  for (const s of [.02, .1, .37, .8]) expect(Math.abs(kept(s).length / ids - s)).toBeLessThan(.01);
  const few = kept(.05), many = new Set(kept(.3)); expect(few.every(i => many.has(i))).toBe(true);
  expect(kept(1).length).toBe(ids); expect(kept(0).length).toBe(0);
  // Kept context lines draw at full line alpha; dropped ones are not rasterized unless a focus tier fades them in.
  for (const quiet of [0, 1]) {
    expect(factor({ ...env, quiet, tier: 0, focus: 1, focusOnly: 0 })).toBe(quiet);
    expect(factor({ ...env, quiet, tier: 255, focus: 1, focusOnly: 0 })).toBe(1);
    expect(factor({ ...env, quiet, tier: 255, focus: .5, focusOnly: 1 })).toBeCloseTo((quiet + (1 - quiet) * .5) * .5, 12);
  }
  expect(edgeShader).toContain('if (!retained && quiet < .5 && (tier == 0u || focus <= 0.) && !hot) { gl_Position = offscreen; return; }');
  // "Focus only" removes context lines before rasterizing (no zero-alpha fragments, no dither speckle).
  expect(edgeShader).toContain('focusOnly > 0. && !pinned && tier == 0u) { gl_Position = offscreen; return; }');
});

test('edge mode setting: three values, validated, defaulted for old settings', () => {
  expect(EDGE_MODES).toEqual(['all', 'focus', 'off']); expect(defaults('links').visuals.edgeMode).toBe('all');
  for (const mode of EDGE_MODES) expect(() => validateVisuals(visuals({ edgeMode: mode }))).not.toThrow();
  for (const bad of ['none', 'Focus', '', 1, null, undefined]) expect(() => validateVisuals({ ...visuals(), edgeMode: bad })).toThrow('visuals.edgeMode must be all, focus or off');
  const old = defaults('links') as any; delete old.visuals.edgeMode;
  expect(upgradeSettings(old, 'links').visuals.edgeMode).toBe('all');
  expect(upgradeSettings({ ...old, visuals: { ...old.visuals, edgeMode: 'focus' } }, 'links').visuals.edgeMode).toBe('focus');
  expect(() => upgradeSettings({ ...old, visuals: { ...old.visuals, edgeMode: 'some' } }, 'links')).toThrow();
});

test('edge dither rounds premultiplied RGBA together: zero stays zero, no clamped dark-line bias', () => {
  const fragment = source.match(/const solidFragment = glsl`([\s\S]*?)`;/)![1]!;
  // Evaluate the actual shader expression for each component (GLSL floor is componentwise).
  const expression = fragment.match(/outputColor = (.*);/)![1]!.replace(/1023u/g, '1023');
  const quantize = new Function('tint', 'h', 'floor', 'float', `return ${expression}`) as (v: number, h: number, f: typeof Math.floor, cast: NumberConstructor) => number;
  for (const alpha of [0, .00001, .0005, .003, .01, .4, 1]) {
    const tint = [.05 * alpha, .4 * alpha, alpha, alpha], sum = [0, 0, 0, 0];
    for (let h = 0; h < 1024; h++) {
      const q = tint.map(v => quantize(v, h, Math.floor, Number));
      expect(q.every(v => v >= 0 && v <= q[3]!)).toBe(true);
      q.forEach((v, i) => sum[i]! += v);
    }
    sum.forEach((v, i) => expect(Math.abs(v / 1024 - tint[i]!)).toBeLessThanOrEqual(1 / (2048 * 255) + 1e-12));
  }
});


test('importance ranks bound the bridge allowance while favouring hub spokes and declared interest', () => {
  const m = 12000, source = Uint32Array.from({ length: m }, (_, e) => e * 2), target = source.map(n => n + 1);
  const offsets = Uint32Array.from({ length: 2 * m + 1 }, (_, n) => n);
  const groups = new Uint32Array(2 * m), interest = new Float32Array(2 * m);
  // Same degree for all pairs. Half bridge groups, one quarter also has declared interest.
  for (let e = m / 2; e < m; e++) groups[target[e]!] = 1;
  for (let e = 3 * m / 4; e < m; e++) interest[source[e]!] = 1;
  const ranked = edgeRanks(source, target, offsets, groups, interest, () => true);
  expect(edgeRanks(source, target, offsets, groups, interest, () => true)).toEqual(ranked);
  for (const share of [0, .01, .1, .5, 1]) { const count = [...ranked].filter(r => r < share * 16777216).length; expect(count).toBeGreaterThanOrEqual(m * share); expect(count).toBeLessThanOrEqual(Math.ceil(m * share / .9)); }
  const buckets = [0, 0, 0, 0]; ranked.forEach((r, e) => { if (r < .1 * 16777216) buckets[Math.floor(e / (m / 4))]!++; });
  expect(buckets[2]!).toBeGreaterThan(buckets[0]! * 1.5); expect(buckets[3]!).toBeGreaterThan(buckets[2]! * 1.5);
  // Hub degree alone biases selection, without dependence on displayed node-size settings.
  const high = Uint32Array.from(offsets, (n, i) => n + (i > 0 ? 10000 : 0)); source.fill(0, m / 2);
  const hubs = edgeRanks(source, target, high, undefined, undefined, () => true);
  expect([...hubs.slice(m / 2)].filter(r => r < .1 * 16777216).length).toBeGreaterThan(1000);
  // Hidden rows do not consume the share. Sparse/off admission includes every eligible row.
  const subset = edgeRanks(source, target, high, groups, interest, e => e % 2 === 0);
  expect([...subset].filter((r, e) => e % 2 === 0 && r < .1 * 16777216)).toHaveLength(m / 20);
  expect(edgeRanks(new Uint32Array(), new Uint32Array(), new Uint32Array([0]), undefined, undefined, () => true)).toHaveLength(0);
});

test('both renderers and picking consume the same importance column and context share', () => {
  expect(edgeShader).toContain('layout(location=4) in uint lineRank;');
  expect(source).toContain('this.integer(4, this.lineRanks)');
  expect(source).toContain('!lineAdmitted(this.inkRank(this.lineRanks[e]!), ink!'); // uncapped picking also respects a filtered software pool
  expect(source).toContain('!lineAdmitted(this.inkRank(this.lineRanks[e]!), ink,'); // sampled Canvas quantiles derive from the same column
  expect(source).not.toContain('unionAlpha');
  expect(source).toContain('edgeAlpha(v, v.zoomAdapt ? 0 : this.visibleEdges');
  expect(source).toContain('edgeAlpha(s.visuals, s.visuals.zoomAdapt ? 0 : this.canvasEdges.length');
  expect(source).toContain('width = 2 * Math.max(.5, this.edgeWidth(zoom))'); expect(source).toContain('ctx.lineWidth = width * wide;');
  expect(source).toContain('return this.settings.edgeSize * zoomFade(this.settings.visuals, this.canvasInk?.source.length ?? this.visibleEdges, zoom, this.width, this.height)');
});

test('label plates are one quad per label: overlapping glyph padding neither hides a neighbour nor doubles plate alpha', () => {
  const fragment = source.match(/const labelFragment = glsl`([\s\S]*?)`;/)![1]!, line = fragment.match(/float a = (.*);/)![1]!;
  const shade = new Function('s', `with (s) { a = ${line.replace(/\b(\d+)\.(?!\d)/g, '$1.0')}; return [alpha, a]; }`) as (s: any) => number[];
  // One row: glyph A's ink reaches its last padded texel, which glyph B's padded quad overlaps.
  const ink = (q: number, x: number) => q === 0 && x === 3 ? 1 : 0;
  for (const t of [1, .5]) {
    const dst = new Array(6).fill(0);
    const draw = (from: number, to: number, glyph: number) => { for (let x = from; x < to; x++) {
      const env: any = { a: 0, alpha: 0, step: (e: number, v: number) => v >= e ? 1 : 0, max: Math.max, plates: .92, tint: { a: t }, atlas: 0, uv: { y: glyph < 0 ? 2 : .5 }, texture: () => ({ a: glyph < 0 ? 0 : ink(glyph, x) }) };
      const [alpha] = shade(env); dst[x] = alpha! + dst[x]! * (1 - alpha!);
    } };
    draw(0, 6, -1); draw(0, 4, 0); draw(2, 6, 1);
    expect(dst[3]).toBeCloseTo(t + .92 * t * (1 - t), 12); // A's ink stays on top; B's quad adds nothing over it
    expect(dst[2]).toBeCloseTo(.92 * t, 12); expect(dst[5]).toBeCloseTo(.92 * t, 12); // no seam where quads overlap
  }
});

test('missing declared interest (NaN) ranks like zero interest instead of poisoning the order', () => {
  const m = 64, source = Uint32Array.from({ length: m }, (_, e) => e * 2), target = source.map(n => n + 1), offsets = Uint32Array.from({ length: 2 * m + 1 }, (_, n) => n);
  const missing = new Float32Array(2 * m).fill(NaN), zero = new Float32Array(2 * m);
  expect(edgeRanks(source, target, offsets, undefined, missing, () => true)).toEqual(edgeRanks(source, target, offsets, undefined, zero, () => true));
  missing[0] = zero[0] = 1;
  expect(edgeRanks(source, target, offsets, undefined, missing, () => true)).toEqual(edgeRanks(source, target, offsets, undefined, zero, () => true));
});

test('edge compositing enum persists, migrates to exact Blend, and rejects unknown modes', () => {
  expect(defaults('links').visuals.edgeCompositing).toBe('blend');
  const old = defaults('links') as any; delete old.visuals.edgeCompositing;
  expect(upgradeSettings(old, 'links').visuals.edgeCompositing).toBe('blend');
  for (const mode of ['blend', 'density'] as const) {
    const saved = JSON.parse(JSON.stringify({ ...old, visuals: { ...old.visuals, edgeCompositing: mode } }));
    expect(upgradeSettings(saved, 'links').visuals.edgeCompositing).toBe(mode);
  }
  for (const bad of ['', 'additive', 1, null, undefined]) expect(() => validateVisuals({ ...visuals(), edgeCompositing: bad })).toThrow('visuals.edgeCompositing');
});

test('density shader power shoulder is monotone, preserves zero, bounds coverage and separates bundles', () => {
  const fragment = source.match(/const densityFragment = glsl`([\s\S]*?)`;/)![1]!;
  const formula = fragment.match(/float a = ([^;]+);/)![1]!;
  const alpha = new Function('d', 'min', `return ${formula}`) as (d: number, min: typeof Math.min) => number;
  const map = (d: number) => alpha(d, Math.min);
  expect(map(0)).toBe(0); expect(map(.155)).toBeGreaterThan(.03);
  expect(map(.155)).toBeLessThan(.155 / 2);
  expect(map(.62) / map(.155)).toBeGreaterThan(4);
  let last = 0;
  for (let i = 0; i <= 4096; i++) { const a = map(i / 1024); expect(a).toBeGreaterThanOrEqual(last); expect(a).toBeLessThanOrEqual(.9); last = a; }
  expect(fragment).toContain('c.a < .99 ? c.rgb / max(c.a, .00001) : outline');
  expect(fragment).toContain('vec4(rgb * a, a)');
  const predicate = edgeShader.match(/if \(layer > 1 && \(layer == 2\) == \((.*?)\)\)/)![1]!
    .replaceAll('0u', '0').replaceAll('0.', '0').replaceAll('gl_InstanceID', 'id').replaceAll('hot', 'id == edgeHovered');
  const protectedEdge = new Function('tier', 'focus', 'id', 'edgeHovered', `return ${predicate}`) as (...args: number[]) => boolean;
  for (const tier of [0, 128, 255]) for (const focus of [0, .5, 1]) for (const hovered of [-1, 7]) {
    expect(protectedEdge(tier, focus, 7, hovered)).toBe(tier > 0 && focus > 0 || hovered === 7);
  }
  expect(edgeShader).toContain('mix(nodeColor(s).rgb, nodeColor(t).rgb, u)');
});

const ZOOM_SWEEP = [4, 2, 1, 0.75, 0.5, 0.25, 0.125, 0.0625, 0.02, 0.005, 0.001] as const;

function syntheticLargeGraph() {
  const nodeCount = 60000, edgeCount = 200000;
  const display = new Float32Array(nodeCount * 2);
  for (let i = 0; i < nodeCount; i++) {
    const cluster = i % 100;
    const cx = (((Math.imul(cluster + 1, 2654435761) >>> 0) / 0xffffffff) - 0.5) * 1800;
    const cy = (((Math.imul(cluster + 1, 2246822519) >>> 0) / 0xffffffff) - 0.5) * 1800;
    const lx = (((Math.imul(i + 1, 1597334677) >>> 0) / 0xffffffff) - 0.5) * 80;
    const ly = (((Math.imul(i + 1, 3812015801) >>> 0) / 0xffffffff) - 0.5) * 80;
    display[i * 2] = cx + lx;
    display[i * 2 + 1] = cy + ly;
  }
  const source = new Uint32Array(edgeCount), target = new Uint32Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) {
    const a = e % nodeCount;
    const b = e % 4 !== 0 ? (a + 100 * (1 + (e % 5))) % nodeCount : (a + 1 + (e % 99)) % nodeCount;
    source[e] = a;
    target[e] = b;
  }
  return { nodeCount, edgeCount, display, source, target };
}

test('monotonic mid-zoom edge visibility: zooming in never drops share, world fade length, or admitted edges', () => {
  const graph = syntheticLargeGraph();
  const sampleRanks = [
    0, 1, 1024, 16384, 65536, 131072, 262144, 524288,
    1048576, 2097152, 4194304, 6291456, 8388608, 10485760, 12582912, 14680064, 16000000, 16777215,
  ];
  const sampleLengths = [20, 80, 300, 900, 2000];
  const sampleEdges: { rank: number; worldLength: number }[] = [];
  for (const rank of sampleRanks) {
    for (const worldLength of sampleLengths) {
      sampleEdges.push({ rank, worldLength });
      sampleEdges.push({ rank: rank | 0x1000000, worldLength });
    }
  }

  for (const carrierCount of [0, 20000]) {
    for (const edgeSize of [0.5, 1, 2]) {
      for (const [width, height, homeRatio] of [[1280, 800, 1], [800, 600, 1.5], [2560, 1440, 1]] as const) {
        const s = defaults('links');
        s.edgeSize = edgeSize;
        s.visuals.zoomAdapt = true;
        s.visuals.edgeOpacity = 0.4;
        s.visuals.edgeMode = 'all';

        const r: any = Object.create(DetailRenderer.prototype);
        Object.assign(r, {
          settings: s,
          projection: { source: graph.source, target: graph.target },
          display: graph.display,
          visibleEdges: graph.edgeCount,
          carrierCount,
          width,
          height,
          fit: Math.min(width / 2200, height / 2200),
          homeRatio,
          camera: { x: 0.5, y: 0.5, ratio: homeRatio },
          edgeDrawn: () => true,
        });

        let prevShare = -Infinity;
        let prevWorldFade = -Infinity;
        let prevAdmitted = sampleEdges.map(() => false);
        let firstShare = 1;

        for (let step = 0; step < ZOOM_SWEEP.length; step++) {
          const zoom = ZOOM_SWEEP[step]!;
          r.camera.ratio = zoom * homeRatio;
          const strokeWidth = 2 * Math.max(0.5, r.edgeWidth(zoom));
          const [share, reach] = r.edgeQuiet(strokeWidth);
          const worldFade = reach / r.scale;
          if (step === 0) firstShare = share;

          expect(share).toBeGreaterThanOrEqual(prevShare - 1e-12);
          expect(worldFade).toBeGreaterThanOrEqual(prevWorldFade - 1e-12);

          const admitted = sampleEdges.map(({ rank, worldLength }) =>
            lineAdmitted(rank, share, worldLength * r.scale, Math.min(reach, 1e9))
          );
          for (let i = 0; i < admitted.length; i++) {
            if (prevAdmitted[i]) expect(admitted[i]).toBe(true);
          }

          prevShare = share;
          prevWorldFade = worldFade;
          prevAdmitted = admitted;
        }

        expect(firstShare).toBeLessThan(1);
        expect(prevShare).toBeGreaterThan(firstShare);
      }
    }

    // zoomAdapt: false always admits every context line at every zoom.
    const offSettings = defaults('links');
    offSettings.visuals.zoomAdapt = false;
    const rOff: any = Object.create(DetailRenderer.prototype);
    Object.assign(rOff, {
      settings: offSettings,
      projection: { source: graph.source, target: graph.target },
      display: graph.display,
      visibleEdges: graph.edgeCount,
      carrierCount,
      width: 1280,
      height: 800,
      fit: 800 / 2200,
      homeRatio: 1,
      camera: { x: 0.5, y: 0.5, ratio: 1 },
      edgeDrawn: () => true,
    });
    for (const zoom of ZOOM_SWEEP) {
      rOff.camera.ratio = zoom;
      const strokeWidth = 2 * Math.max(0.5, rOff.edgeWidth(zoom));
      expect(rOff.edgeQuiet(strokeWidth)).toEqual([1, Infinity]);
    }
  }
});

function withWindowDpr(dpr: number, run: () => void) {
  const g = globalThis as any;
  const had = Object.prototype.hasOwnProperty.call(g, 'window');
  const prev = g.window;
  g.window = { ...(prev && typeof prev === 'object' ? prev : {}), devicePixelRatio: dpr };
  try { run(); }
  finally {
    if (had) g.window = prev;
    else delete g.window;
  }
}

function withDeviceFrameSpy(run: (calls: number[]) => void) {
  const original = devicePerformance.frame;
  const calls: number[] = [];
  devicePerformance.frame = function (ms: number) { calls.push(ms); };
  try { run(calls); }
  finally { devicePerformance.frame = original; }
}

function makeMockGl(maxTextureSize = 8192, maxViewportDims: [number, number] = [8192, 8192]) {
  const events: string[] = [];
  const texAllocations: { width: number; height: number }[] = [];
  let deletedFramebuffers = 0, deletedTextures = 0, finishCalls = 0, drawCalls = 0;
  const gl: any = {
    MAX_TEXTURE_SIZE: 0x0D33,
    MAX_VIEWPORT_DIMS: 0x0D3A,
    COLOR_BUFFER_BIT: 0x4000,
    TEXTURE0: 0x84C0,
    TEXTURE_2D: 0x0DE1,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    CLAMP_TO_EDGE: 0x812F,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8D40,
    COLOR_ATTACHMENT0: 0x8CE0,
    FRAMEBUFFER_COMPLETE: 0x8CD5,
    NO_ERROR: 0,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    TRIANGLES: 4,
    UNSIGNED_SHORT: 0x1403,
    getParameter(param: number) {
      if (param === gl.MAX_TEXTURE_SIZE) return maxTextureSize;
      if (param === gl.MAX_VIEWPORT_DIMS) return maxViewportDims;
      return 0;
    },
    isContextLost: () => false,
    getError: () => 0,
    checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
    createTexture: () => ({ kind: 'tex' }),
    createFramebuffer: () => ({ kind: 'fbo' }),
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    texImage2D(_target: number, _level: number, _internalFormat: number, width: number, height: number) {
      texAllocations.push({ width, height });
    },
    bindFramebuffer() {},
    framebufferTexture2D() {},
    deleteFramebuffer() { deletedFramebuffers++; },
    deleteTexture() { deletedTextures++; },
    viewport() {},
    clearColor() {},
    clear() {},
    blendFunc() {},
    useProgram() {},
    uniform1i() {},
    uniform1f() {},
    uniform2f() {},
    uniform3f() {},
    bindVertexArray() {},
    drawElementsInstanced() { drawCalls++; events.push('draw'); },
    drawArrays() { drawCalls++; events.push('draw'); },
    drawArraysInstanced() { drawCalls++; events.push('draw'); },
    finish() { finishCalls++; events.push('finish'); },
  };
  return {
    gl,
    events,
    texAllocations,
    stats: () => ({ deletedFramebuffers, deletedTextures, finishCalls, drawCalls }),
  };
}

function makeWebGLRenderer(options: {
  width?: number;
  height?: number;
  dpr?: number;
  visibleNodes?: number;
  visibleEdges?: number;
  edgeCompositing?: 'blend' | 'density';
  maxTextureSize?: number;
  maxViewportDims?: [number, number];
  onToDataURL?: (type: string, renderer: any) => string;
} = {}) {
  const width = options.width ?? 1600;
  const height = options.height ?? 1000;
  const dpr = options.dpr ?? 1;
  const visibleNodes = options.visibleNodes ?? 5000;
  const visibleEdges = options.visibleEdges ?? 120000;
  const mockGl = makeMockGl(options.maxTextureSize ?? 8192, options.maxViewportDims ?? [8192, 8192]);
  const s = defaults('links');
  s.visuals.zoomAdapt = true;
  s.visuals.edgeCompositing = options.edgeCompositing ?? 'blend';
  s.visuals.edgeMode = 'all';
  s.visuals.edgeOpacity = 0.4;
  s.visuals.curvedEdges = true;
  s.visuals.curvature = 0.12;
  s.visuals.curvesMaxEdges = 60000;
  s.visuals.glow = 0.4;
  s.visuals.glowMaxNodes = 1000;

  const uniforms = new Proxy({}, { get: () => ({}) });
  const visible = new Uint8Array(visibleNodes).fill(1);
  let overlayCalls = 0, refreshCalls = 0, toDataURLCalls = 0;

  const r: any = Object.create(DetailRenderer.prototype);
  const canvas = {
    width: Math.round(width * dpr),
    height: Math.round(height * dpr),
    toDataURL(type: string) {
      toDataURLCalls++;
      mockGl.events.push('toDataURL');
      return options.onToDataURL ? options.onToDataURL(type, r) : 'data:image/png;base64,synthetic';
    },
  };

  Object.assign(r, {
    gl: mockGl.gl,
    ctx: null,
    canvas,
    disposed: false,
    lost: false,
    ready: true,
    settings: s,
    width,
    height,
    dpr,
    fit: 1,
    homeRatio: 1,
    camera: { x: 0.5, y: 0.5, ratio: 1 },
    cameraFrame: { minX: 0, minY: 0, width: 100, height: 100 },
    theme: { palette: new Uint8Array(32), background: '#141b26', edge: '#43566e', text: '#edf4ff', accent: '#6ea8fe', font: 'sans-serif' },
    visible,
    filterVisible: visible,
    visibleNodes,
    visibleEdges,
    groupCount: 0,
    carrierCount: 0,
    visibleCarriers: 0,
    projection: {
      nodeCount: visibleNodes,
      source: new Uint32Array([0, 1]),
      target: new Uint32Array([1, 0]),
      carrierNodes: new Uint32Array(visibleNodes),
      offsets: new Uint32Array(visibleNodes + 1),
    },
    display: new Float32Array(visibleNodes * 2),
    sizes: new Float32Array(visibleNodes).fill(1),
    edgeOn: new Uint8Array([1, 1]),
    edgeTier: new Uint8Array(2),
    lineRanks: new Uint32Array(2),
    carrierGeometry: { groups: [], enabled: new Uint8Array([1, 1]), ends: new Uint32Array(2), nodes: new Uint32Array(visibleNodes).fill(0xffffffff) },
    stateBytes: new Uint8Array(visibleNodes * 4),
    colorBytes: new Uint8Array(visibleNodes * 4).fill(255),
    programs: Array.from({ length: 5 }, () => ({ handle: {}, uniforms })),
    vaos: [{}, {}, {}, {}],
    labelVaos: [],
    textures: [{}, {}, {}, {}, {}, {}],
    densityBuffer: null,
    densitySize: [0, 0],
    densityReady: false,
    discData: [new Float32Array(), new Float32Array()],
    positionWidth: 2048,
    hovered: -1,
    selected: -1,
    hoveredEdge: -1,
    selectedEdges: [],
    focusNode: -1,
    lensAnchor: -1,
    lensBlend: 0,
    tierMask: 15,
    focusLevel: 0,
    focusTarget: 0,
    heldBudget: 1,
    keep: 1,
    labelLevel: -1,
    directs: [],
    near: [],
    fx: [1, 0],
    hoverFx: { n: -1, at: 0, out: false },
    view: {},
    layoutActive: false,
    motionMedia: { matches: false },
    timings: { maxDraw: 17 },
    edgeDrawn: () => true,
    placeOverlay: () => { overlayCalls++; },
    refresh: () => { refreshCalls++; },
  });
  r.choosePolicy();

  return {
    r,
    mockGl,
    counts: () => ({ overlayCalls, refreshCalls, toDataURLCalls }),
  };
}

function makeCanvasRenderer(onToDataURL?: (type: string, renderer: any) => string) {
  const width = 800, height = 600, dpr = 1;
  const visibleNodes = 40, visibleEdges = 60;
  const s = defaults('links');
  s.canvasMaxDetailNodes = 10;
  s.canvasMaxDetailEdges = 15;
  s.visuals.zoomAdapt = true;
  s.visuals.edgeCompositing = 'blend';
  s.visuals.edgeMode = 'all';
  s.visuals.edgeOpacity = 0.4;

  const source = new Uint32Array(visibleEdges);
  const target = new Uint32Array(visibleEdges);
  for (let e = 0; e < visibleEdges; e++) {
    source[e] = e % visibleNodes;
    target[e] = (e + 1) % visibleNodes;
  }
  const display = new Float32Array(visibleNodes * 2);
  for (let i = 0; i < visibleNodes; i++) {
    display[i * 2] = 10 + (i % 10) * 8;
    display[i * 2 + 1] = 10 + Math.floor(i / 10) * 15;
  }
  const visible = new Uint8Array(visibleNodes).fill(1);
  const stateBytes = new Uint8Array(visibleNodes * 4);
  for (let i = 0; i < visibleNodes; i++) stateBytes[i * 4] = 255;

  let moved = 0, arcs = 0, overlayCalls = 0, refreshCalls = 0, prepareCalls = 0;
  const ctx: any = {
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    textBaseline: 'top',
    font: '',
    setTransform() {},
    fillRect() {},
    beginPath() {},
    moveTo() { moved++; },
    lineTo() {},
    stroke() {},
    arc() { arcs++; },
    fill() {},
    fillText() {},
  };

  const originalCanvasEdges = new Uint32Array([0, 1, 2]);
  const originalCanvasInk = {
    source: new Uint32Array([0, 1, 2]),
    target: new Uint32Array([1, 2, 3]),
    ranks: new Map([[0, 0]]),
    protectedRows: new Set<number>(),
    protectedNodes: new Set<number>(),
    centers: new Set<number>(),
  };
  const canvasHint = { hidden: false, textContent: 'Sampled notes and connections', title: '' };

  const r: any = Object.create(DetailRenderer.prototype);
  const canvas = {
    width: width * dpr,
    height: height * dpr,
    toDataURL(type: string) {
      return onToDataURL ? onToDataURL(type, r) : 'data:image/png;base64,canvas-synthetic';
    },
  };

  Object.assign(r, {
    gl: null,
    ctx,
    canvas,
    disposed: false,
    lost: false,
    ready: true,
    settings: s,
    width,
    height,
    dpr,
    fit: 1,
    homeRatio: 1,
    camera: { x: 0.5, y: 0.5, ratio: 1 },
    cameraFrame: { minX: 0, minY: 0, width: 100, height: 100 },
    theme: { palette: new Uint8Array(32), background: '#141b26', edge: '#43566e', text: '#edf4ff', accent: '#6ea8fe', font: 'sans-serif' },
    visible,
    filterVisible: visible,
    visibleNodes,
    visibleEdges,
    groupCount: 0,
    carrierCount: 0,
    visibleCarriers: 0,
    projection: {
      nodeCount: visibleNodes,
      source,
      target,
      carrierNodes: new Uint32Array(visibleNodes),
      offsets: new Uint32Array(visibleNodes + 1),
    },
    edges: { offsets: new Uint32Array(visibleNodes + 1), edges: new Uint32Array(0) },
    display,
    sizes: new Float32Array(visibleNodes).fill(1),
    edgeOn: new Uint8Array(visibleEdges).fill(1),
    edgeTier: new Uint8Array(visibleEdges),
    lineRanks: new Uint32Array(visibleEdges),
    carrierGeometry: {
      groups: [],
      enabled: new Uint8Array(visibleEdges).fill(1),
      ends: new Uint32Array(visibleEdges),
      nodes: new Uint32Array(visibleNodes).fill(0xffffffff),
    },
    stateBytes,
    colorBytes: new Uint8Array(visibleNodes * 4).fill(255),
    reducedCanvas: true,
    canvasEdges: originalCanvasEdges,
    canvasInk: originalCanvasInk,
    canvasRules: 1,
    canvasHover: -1,
    canvasHint,
    canvasBatches: [[], [], []],
    canvasNodes: new Set<number>(),
    paintedDots: new Set<number>(),
    paintedLines: new Set<number>(),
    hubs: [],
    hovered: -1,
    selected: -1,
    hoveredEdge: -1,
    selectedEdges: [],
    focusNode: -1,
    lensAnchor: -1,
    lensBlend: 0,
    tierMask: 15,
    focusLevel: 0,
    focusTarget: 0,
    heldBudget: 1,
    keep: 1,
    labelLevel: -1,
    directs: [],
    near: [],
    fx: [1, 0],
    hoverFx: { n: -1, at: 0, out: false },
    view: {},
    layoutActive: false,
    replayAfterPaint: false,
    motionMedia: { matches: false },
    input: { replayHover() {} },
    timings: { maxDraw: 11 },
    edgeDrawn: () => true,
    placeOverlay: () => { overlayCalls++; },
    refresh: () => { refreshCalls++; },
  });
  const protoPrepare = (DetailRenderer.prototype as any).prepareCanvasRows;
  r.prepareCanvasRows = function () { prepareCalls++; return protoPrepare.call(this); };
  r.choosePolicy();

  return {
    r,
    originalCanvasEdges,
    originalCanvasInk,
    counts: () => ({ moved, arcs, overlayCalls, refreshCalls, prepareCalls }),
  };
}

test('renderImage WebGL2 path applies full-detail overrides, caps resolution and density FBO, and restores all state', () => {
  withWindowDpr(1, () => withDeviceFrameSpy(frameCalls => {
    let snap: any;
    const { r, mockGl, counts } = makeWebGLRenderer({
      width: 1600,
      height: 1000,
      dpr: 1,
      visibleNodes: 5000,
      visibleEdges: 120000,
      edgeCompositing: 'blend',
      onToDataURL(type, inst) {
        snap = {
          type,
          zoomAdapt: inst.settings.visuals.zoomAdapt,
          edgeCompositing: inst.settings.visuals.edgeCompositing,
          curvesMaxEdges: inst.settings.visuals.curvesMaxEdges,
          glowMaxNodes: inst.settings.visuals.glowMaxNodes,
          policyCurves: inst.policy.curves,
          policyGlow: inst.policy.glow,
          dpr: inst.dpr,
          renderOverride: inst.renderOverride,
          canvasW: inst.canvas.width,
          canvasH: inst.canvas.height,
          densitySize: [...inst.densitySize],
          hasDensityBuffer: !!inst.densityBuffer,
        };
        return 'data:image/png;base64,synthetic-webgl';
      },
    });
    const originalSettings = r.settings;
    const originalPolicy = r.policy;
    expect(originalPolicy.curves).toBe(false);
    expect(originalPolicy.glow).toBe(0);

    const url = r.renderImage(2);
    expect(url).toBe('data:image/png;base64,synthetic-webgl');

    // During renderImage paint: full-detail overrides, 3200x2000 pixel buffer and density target.
    expect(snap).toEqual({
      type: 'image/png',
      zoomAdapt: false,
      edgeCompositing: 'density',
      curvesMaxEdges: 120000,
      glowMaxNodes: 5000,
      policyCurves: true,
      policyGlow: 0.4,
      dpr: 2,
      renderOverride: 2,
      canvasW: 3200,
      canvasH: 2000,
      densitySize: [3200, 2000],
      hasDensityBuffer: true,
    });

    // gl.finish() ran after draws and before toDataURL; overlay, devicePerformance and maxDraw untouched.
    const stats = mockGl.stats();
    expect(stats.finishCalls).toBe(1);
    expect(stats.drawCalls).toBeGreaterThan(0);
    expect(mockGl.events.lastIndexOf('draw')).toBeLessThan(mockGl.events.indexOf('finish'));
    expect(mockGl.events.indexOf('finish')).toBeLessThan(mockGl.events.indexOf('toDataURL'));
    expect(mockGl.texAllocations).toContainEqual({ width: 3200, height: 2000 });
    expect(counts().overlayCalls).toBe(0);
    expect(frameCalls).toHaveLength(0);
    expect(r.timings.maxDraw).toBe(17);

    // State restored cleanly, temporary density FBO dropped, and refresh triggered.
    expect(r.settings).toBe(originalSettings);
    expect(r.policy).toBe(originalPolicy);
    expect(r.dpr).toBe(1);
    expect(r.canvas.width).toBe(1600);
    expect(r.canvas.height).toBe(1000);
    expect(r.renderOverride).toBeUndefined();
    expect(r.densityBuffer).toBeNull();
    expect(r.textures[6]).toBeUndefined();
    expect(r.densitySize).toEqual([0, 0]);
    expect(r.densityReady).toBe(false);
    expect(stats.deletedFramebuffers).toBe(1);
    expect(stats.deletedTextures).toBe(1);
    expect(counts().refreshCalls).toBe(1);
  }));

  // Normal 4096 cap (including density FBO up to 4096) and preserving FBO when original mode is already density.
  withWindowDpr(2, () => {
    let snap: any;
    const { r, mockGl } = makeWebGLRenderer({
      width: 2500,
      height: 1500,
      dpr: 2,
      edgeCompositing: 'density',
      maxTextureSize: 8192,
      maxViewportDims: [8192, 8192],
      onToDataURL(_type, inst) {
        snap = { w: inst.canvas.width, h: inst.canvas.height, dpr: inst.dpr, densitySize: [...inst.densitySize] };
        return 'data:image/png;base64,cap-4096';
      },
    });
    expect(r.renderImage(2)).toBe('data:image/png;base64,cap-4096');
    expect(snap.w).toBe(4096);
    expect(snap.h).toBe(Math.round(1500 * (4096 / 2500)));
    expect(snap.dpr).toBeCloseTo(4096 / 2500, 12);
    expect(snap.densitySize).toEqual([4096, Math.round(1500 * (4096 / 2500))]);
    expect(mockGl.stats().deletedFramebuffers).toBe(0);
    expect(r.densityBuffer).not.toBeNull();
    expect(r.canvas.width).toBe(5000);
    expect(r.canvas.height).toBe(3000);
  });

  // GPU limits below 4096: MAX_TEXTURE_SIZE = 2048 and MAX_VIEWPORT_DIMS = [1024, 2048].
  withWindowDpr(1, () => {
    let texCapSnap: any;
    const texCap = makeWebGLRenderer({
      width: 1600,
      height: 1000,
      maxTextureSize: 2048,
      maxViewportDims: [4096, 4096],
      onToDataURL(_type, inst) {
        texCapSnap = { w: inst.canvas.width, h: inst.canvas.height, densitySize: [...inst.densitySize] };
        return 'data:image/png;base64,cap-2048';
      },
    });
    expect(texCap.r.renderImage(4)).toBe('data:image/png;base64,cap-2048');
    expect(texCapSnap).toEqual({ w: 2048, h: 1280, densitySize: [2048, 1280] });

    let vpCapSnap: any;
    const vpCap = makeWebGLRenderer({
      width: 800,
      height: 600,
      maxTextureSize: 2048,
      maxViewportDims: [1024, 2048],
      onToDataURL(_type, inst) {
        vpCapSnap = { w: inst.canvas.width, h: inst.canvas.height, dpr: inst.dpr, densitySize: [...inst.densitySize] };
        return 'data:image/png;base64,cap-1024';
      },
    });
    expect(vpCap.r.renderImage(4)).toBe('data:image/png;base64,cap-1024');
    expect(vpCapSnap.w).toBe(1024);
    expect(vpCapSnap.h).toBe(768);
    expect(vpCapSnap.dpr).toBeCloseTo(1024 / 800, 12);
    expect(vpCapSnap.densitySize).toEqual([1024, 768]);
  });
});

test('renderImage Canvas 2D path lifts detail caps, repaints full rows without overlay/perf side effects, and restores state', () => {
  withWindowDpr(1, () => withDeviceFrameSpy(frameCalls => {
    let snap: any;
    const { r, originalCanvasEdges, originalCanvasInk, counts } = makeCanvasRenderer((type, inst) => {
      snap = {
        type,
        maxNodes: inst.settings.canvasMaxDetailNodes,
        maxEdges: inst.settings.canvasMaxDetailEdges,
        zoomAdapt: inst.settings.visuals.zoomAdapt,
        reducedCanvas: inst.reducedCanvas,
        edgeRows: inst.canvasEdges.length,
        canvasInk: inst.canvasInk,
        hintHidden: inst.canvasHint.hidden,
        dpr: inst.dpr,
        renderOverride: inst.renderOverride,
        canvasW: inst.canvas.width,
        canvasH: inst.canvas.height,
      };
      return 'data:image/png;base64,canvas-full';
    });
    const originalSettings = r.settings;
    const originalPolicy = r.policy;

    const url = r.renderImage(2);
    expect(url).toBe('data:image/png;base64,canvas-full');
    expect(snap).toEqual({
      type: 'image/png',
      maxNodes: 40,
      maxEdges: 60,
      zoomAdapt: false,
      reducedCanvas: false,
      edgeRows: 60,
      canvasInk: undefined,
      hintHidden: true,
      dpr: 2,
      renderOverride: 2,
      canvasW: 1600,
      canvasH: 1200,
    });

    expect(counts().prepareCalls).toBe(1);
    expect(counts().moved).toBe(60);
    expect(counts().arcs).toBe(40);
    expect(counts().overlayCalls).toBe(0);
    expect(frameCalls).toHaveLength(0);
    expect(counts().refreshCalls).toBe(1);

    // Every Canvas 2D and renderer field is cleanly restored.
    expect(r.reducedCanvas).toBe(true);
    expect(r.canvasEdges).toBe(originalCanvasEdges);
    expect(r.canvasInk).toBe(originalCanvasInk);
    expect(r.canvasRules).toBe(1);
    expect(r.canvasHint.hidden).toBe(false);
    expect(r.canvas.width).toBe(800);
    expect(r.canvas.height).toBe(600);
    expect(r.dpr).toBe(1);
    expect(r.settings).toBe(originalSettings);
    expect(r.policy).toBe(originalPolicy);
    expect(r.renderOverride).toBeUndefined();
  }));
});

test('renderImage guards disposed/lost/unready states and restores all state when toDataURL throws', () => {
  withWindowDpr(1, () => {
    for (const guard of [{ disposed: true }, { lost: true }, { ready: false }] as const) {
      const { r, mockGl, counts } = makeWebGLRenderer();
      Object.assign(r, guard);
      expect(r.renderImage(2)).toBeUndefined();
      expect(counts().toDataURLCalls).toBe(0);
      expect(counts().refreshCalls).toBe(0);
      expect(mockGl.stats().drawCalls).toBe(0);
      expect(mockGl.stats().finishCalls).toBe(0);
      expect(r.renderOverride).toBeUndefined();
      expect(r.canvas.width).toBe(1600);
      expect(r.canvas.height).toBe(1000);
    }

    // WebGL2 throw in toDataURL: finally restores every field and drops temporary density FBO.
    const webgl = makeWebGLRenderer({
      edgeCompositing: 'blend',
      onToDataURL() { throw new Error('synthetic webgl export failure'); },
    });
    const origGlSettings = webgl.r.settings;
    const origGlPolicy = webgl.r.policy;
    expect(() => webgl.r.renderImage(2)).toThrow('synthetic webgl export failure');
    expect(webgl.r.settings).toBe(origGlSettings);
    expect(webgl.r.policy).toBe(origGlPolicy);
    expect(webgl.r.dpr).toBe(1);
    expect(webgl.r.canvas.width).toBe(1600);
    expect(webgl.r.canvas.height).toBe(1000);
    expect(webgl.r.renderOverride).toBeUndefined();
    expect(webgl.r.densityBuffer).toBeNull();
    expect(webgl.r.textures[6]).toBeUndefined();
    expect(webgl.r.densitySize).toEqual([0, 0]);
    expect(webgl.r.densityReady).toBe(false);
    expect(webgl.mockGl.stats().deletedFramebuffers).toBe(1);
    expect(webgl.mockGl.stats().deletedTextures).toBe(1);
    expect(webgl.counts().refreshCalls).toBe(1);

    // Canvas 2D throw in toDataURL: finally restores reducedCanvas, rows, hint, dimensions, and settings.
    const canvas = makeCanvasRenderer(() => { throw new Error('synthetic canvas export failure'); });
    const origCanvasSettings = canvas.r.settings;
    const origCanvasPolicy = canvas.r.policy;
    expect(() => canvas.r.renderImage(2)).toThrow('synthetic canvas export failure');
    expect(canvas.r.settings).toBe(origCanvasSettings);
    expect(canvas.r.policy).toBe(origCanvasPolicy);
    expect(canvas.r.dpr).toBe(1);
    expect(canvas.r.reducedCanvas).toBe(true);
    expect(canvas.r.canvasEdges).toBe(canvas.originalCanvasEdges);
    expect(canvas.r.canvasInk).toBe(canvas.originalCanvasInk);
    expect(canvas.r.canvasRules).toBe(1);
    expect(canvas.r.canvasHint.hidden).toBe(false);
    expect(canvas.r.canvas.width).toBe(800);
    expect(canvas.r.canvas.height).toBe(600);
    expect(canvas.r.renderOverride).toBeUndefined();
    expect(canvas.counts().refreshCalls).toBe(1);
  });
});
