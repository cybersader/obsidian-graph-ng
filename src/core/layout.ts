import { fail, isInt } from "./declaration";
import { DEFAULT_LAYOUT, validateLayout, usesVisualStop, VISUAL_STRIDE, type LayoutOptions } from './layout-options';
import { BarnesHut } from './barnes-hut';
import { scalarLayoutKernel, type ScalarLayoutKernel } from './wasm-kernel';
export { DEFAULT_LAYOUT, VISUAL_STRIDE, type LayoutOptions } from './layout-options';
export interface LayoutInput {
  count: number;
  source: Uint32Array;
  target: Uint32Array;
  /** Optional authoritative undirected CSR; legacy callers may supply edges only. */
  offsets?: Uint32Array;
  targets?: Uint32Array;
  /** Borrowed declared child-to-parent CSR; independent of the link edges and their mass. */
  up?: { offsets: Uint32Array; targets: Uint32Array };
  seed: number;
  initial?: Float32Array;
  movable?: Uint8Array;
}
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}
export function initialPositions(count: number, seed: number, radius: number): Float32Array {
  const rng = random(seed), p = new Float32Array(count * 2);
  // Constant spacing, not a fixed-size square crushed by O(n) repulsion.
  radius *= Math.sqrt(Math.max(1, count));
  for (let i = 0; i < count; i++) { const angle = rng() * Math.PI * 2, r = Math.sqrt(rng()) * radius; p[2 * i] = Math.cos(angle) * r; p[2 * i + 1] = Math.sin(angle) * r; }
  return p;
}
/** Presentation placement for genuinely unlinked notes; no invented topology. Hierarchy
 * participants stay in the solver. Stable note order gives evenly spaced outer rings. */
export function isolateRing(input: LayoutInput) {
  const linked = new Uint8Array(input.count);
  for (const n of input.source) linked[n] = 1;
  for (const n of input.target) linked[n] = 1;
  if (input.up) for (let i = 0; i < input.count; i++) for (let j = input.up.offsets[i]!; j < input.up.offsets[i + 1]!; j++) linked[i] = linked[input.up.targets[j]!] = 1;
  const ids: number[] = [];
  for (let i = 0; i < input.count; i++) if (!linked[i] && (!input.movable || input.movable[i])) ids.push(i);
  return (p: Float32Array) => {
    if (!ids.length) return;
    let radius = 1;
    for (let i = 0; i < input.count; i++) if (linked[i] || input.movable && !input.movable[i]) radius = Math.max(radius, Math.hypot(p[2 * i]!, p[2 * i + 1]!));
    const perRing = Math.max(12, Math.ceil(Math.sqrt(input.count) * 6));
    ids.forEach((n, i) => {
      const ring = Math.floor(i / perRing), count = Math.min(perRing, ids.length - ring * perRing);
      const angle = (i % perRing) * Math.PI * 2 / count, r = radius * (1.08 + ring * .04);
      p[2 * n] = Math.cos(angle) * r; p[2 * n + 1] = Math.sin(angle) * r;
    });
  };
}
/** Observe the existing RMS reductions on fixed numerical steps, never on a timer or preview.
 * A visibly still pass gets a short path. Noisy large layouts must sustain the wider band.
 * Full/absolute-threshold runs retain their original stopping semantics and cache identity. */
export function visualStop(options: LayoutOptions, graphics = false, masked = false) {
  if (masked || !usesVisualStop(options)) return;
  const scale = options.force.slowDown / (options.force.adjustSizes ? .3 : 1);
  let quiet = 0, narrow = 0, still = 0, pictures = 0, stable = 0, noisy = false;
  let previous: Float32Array | undefined;
  return (iteration: number, movement: number, extent: number, positions: Float32Array) => {
    if (iteration % VISUAL_STRIDE) return false;
    const displacement = movement * scale;
    quiet = displacement <= .004 * extent ? quiet + 1 : 0;
    narrow = displacement <= .00235 * extent ? narrow + 1 : 0;
    still = displacement <= .0005 * extent ? still + 1 : 0;
    // A low instantaneous speed can hide coherent drift on a long pass. Compare
    // two actual pictures once that history exists, rather than trusting the dip.
    noisy ||= displacement > .01 * extent;
    if (iteration % 2048 === 0) {
      const n = positions.length / 2, count = Math.min(n, 128);
      previous ??= new Float32Array(2 * count);
      let sum = 0;
      for (let j = 0; j < count; j++) {
        const at = 2 * Math.floor((j + .5) * n / count);
        for (let k = 0; k < 2; k++) {
          const value = positions[at + k]!; sum += (value - previous[2*j+k]!) ** 2; previous[2*j+k] = value;
        }
      }
      stable = pictures > 0 && !noisy && sum * Math.max(1, options.force.slowDown) ** 2 <= count * (.03 * extent) ** 2 ? stable + 1 : 0;
      pictures++; noisy = false;
    }
    return still >= 4 || (pictures >= 4 ? stable >= 4 : quiet >= 72 && narrow >= (graphics ? 8 : 2));
  };
}
/** Shared admission for solving or retaining a stopped warm start, without allocating solver scratch. */
export function validateLayoutInput(input: LayoutInput, options: LayoutOptions) {
  validateLayout(options);
  const n = input.count;
  if (!isInt(n) || n < 0 || input.source.length !== input.target.length || (input.initial && input.initial.length !== n * 2) || (input.movable && input.movable.length !== n)) fail('Invalid layout input');
  for (let e = 0; e < input.source.length; e++) if (input.source[e]! >= n || input.target[e]! >= n) fail('Invalid layout endpoint');
  if (input.up) {
    const { offsets, targets } = input.up;
    if (offsets.length !== n + 1 || offsets[0] !== 0 || offsets[n] !== targets.length) fail('Invalid hierarchy CSR');
    for (let i = 0; i < n; i++) if (offsets[i]! > offsets[i + 1]!) fail('Invalid hierarchy CSR');
    for (const parent of targets) if (parent >= n) fail('Invalid hierarchy endpoint');
  }
  if (input.offsets || input.targets) {
    const { offsets, targets } = input;
    if (!offsets || !targets || offsets.length !== n + 1 || offsets[0] !== 0 || offsets[n] !== targets.length) fail('Invalid layout CSR');
    for (let i = 0; i < n; i++) if (offsets[i]! > offsets[i + 1]!) fail('Invalid layout CSR');
    for (const target of targets) if (target >= n) fail('Invalid layout CSR endpoint');
  }
  if (input.initial && !input.initial.every(Number.isFinite)) fail('Invalid initial positions');
}
/** Shared validated columns for Processor and WebGPU solvers without allocating a Barnes-Hut tree. */
export function prepareLayoutColumns(input: LayoutInput, options: LayoutOptions) {
  validateLayoutInput(input, options);
  const n = input.count;
  let familyDegree: Uint32Array | undefined;
  if (input.up && options.force.familyPull) {
    const { offsets, targets } = input.up; familyDegree = new Uint32Array(n);
    for (let i = 0; i < n; i++) familyDegree[i] = offsets[i + 1]! - offsets[i]!;
    for (const parent of targets) familyDegree[parent]!++;
  }
  const positions = input.initial ? input.initial.slice() : initialPositions(n, input.seed ^ options.seed, options.initialRadius);
  if (!input.initial && !positions.every(Number.isFinite)) fail('Invalid initial positions');
  const mass = new Float32Array(n).fill(1);
  if (input.offsets) {
    const { offsets } = input;
    for (let i = 0; i < n; i++) mass[i]! += offsets[i + 1]! - offsets[i]!;
  } else for (let e = 0; e < input.source.length; e++) { mass[input.source[e]!]!++; mass[input.target[e]!]!++; }
  let radii: Float32Array | undefined;
  if (options.force.adjustSizes) {
    let max = 1; for (const m of mass) max = Math.max(max, m - 1);
    radii = mass.map(m => options.nodeRadius * Math.max(1, Math.sqrt(n) / 16) * Math.sqrt(1 + 24 * Math.sqrt((m - 1) / max)));
  }
  let hubMass: Float32Array | undefined;
  if (options.force.hubGravity) {
    hubMass = new Float32Array(n);
    for (let e = 0; e < input.source.length; e++) {
      const a = input.source[e]!, b = input.target[e]!;
      if (mass[a]! < mass[b]!) hubMass[a]! += Math.sqrt(mass[b]!);
      else if (mass[b]! < mass[a]!) hubMass[b]! += Math.sqrt(mass[a]!);
    }
  }
  const compensation = options.force.outboundAttractionDistribution && n ? mass.reduce((sum, m) => sum + m, 0) / n : 1;
  return { positions, mass, radii, compensation, hubMass, familyDegree };
}
/** Persistent ForceAtlas2 integrator over borrowed edge columns and CSR degree.
 * Equations: Jacomy et al., PLOS ONE 2014, doi:10.1371/journal.pone.0098679.
 * Scheduling never resets force/convergence history. Arrays are the only per-node
 * state, and fixed nodes still contribute mass/attraction to movable neighbors.
 */
export class LayoutSolver {
  readonly positions: Float32Array;
  readonly limit: number;
  iteration = 0;
  extent = 0;
  movement = Infinity;
  looksDone = false;
  #visual: ReturnType<typeof visualStop>;
  #quiet = 0;
  #mass: Float32Array;
  #radii?: Float32Array;
  #forces: Float32Array;
  private oldForces: Float32Array;
  #convergence: Float32Array;
  private tree?: BarnesHut;
  #familyDegree?: Uint32Array;
  #hubMass?: Float32Array;
  #sqrtMass?: Float64Array;
  #compensation = 1;
  private kernel?: ScalarLayoutKernel;
  #maxRadius = 0;
  /** JS override is an internal differential-test seam, not a saved physics setting. */
  #input: LayoutInput; #options: LayoutOptions;
  constructor(input: LayoutInput, options: LayoutOptions, backend: 'auto' | 'js' = 'auto') {
    this.#input = input; this.#options = options;
    const cols = prepareLayoutColumns(input, options), n = input.count;
    this.#visual = visualStop(options, false, !!input.movable);
    this.positions = cols.positions; this.#mass = cols.mass; this.#radii = cols.radii;
    this.#compensation = cols.compensation; this.#hubMass = cols.hubMass; this.#familyDegree = cols.familyDegree;
    if (this.#hubMass) this.#sqrtMass = Float64Array.from(this.#mass, Math.sqrt);
    this.limit = input.movable ? options.relaxIterations : options.iterations;
    this.#forces = new Float32Array(n * 2); this.oldForces = new Float32Array(n * 2); this.#convergence = new Float32Array(n).fill(1);
    if (options.force.barnesHutOptimize && n) {
      this.tree = new BarnesHut(n);
      if (backend !== 'js') this.kernel = scalarLayoutKernel(this.tree, n, input.source, input.target, this.#mass, this.#radii, input.movable);
      if (this.#radii) for (const radius of this.#radii) this.#maxRadius = Math.max(this.#maxRadius, radius);
    }
  }
  /** Borrowed numeric inputs for optional compute adapters; never a second graph authority. */
  get adapterColumns() { return { mass: this.#mass, radii: this.#radii, compensation: this.#compensation, hubMass: this.#hubMass, familyDegree: this.#familyDegree }; }
  get kernelBackend(): 'wasm-scalar' | 'js' { return this.kernel?.active ? 'wasm-scalar' : 'js'; }
  get settled(): boolean { return !this.#input.count || this.#quiet >= Math.min(this.limit, this.#options.convergenceIterations); }
  get done(): boolean { return this.looksDone || !this.#input.count || this.iteration >= this.limit || (this.#options.convergenceThreshold > 0 && this.settled); }
  step(): void { this.#stepParts(false).next(); }
  /** Yield only before position integration. Cancelling abandons force scratch, not half a position column. */
  async stepResponsive(yieldNow: () => Promise<void>, stopped: () => boolean): Promise<boolean> {
    if (this.#input.count < 512 && this.tree) { this.step(); return true; }
    let last = performance.now();
    for (const _ of this.#stepParts(true)) {
      if (performance.now() - last < 8) continue;
      await yieldNow(); if (stopped()) return false; last = performance.now();
    }
    return true;
  }
  *#stepParts(sliced: boolean) {
    if (this.done) return;
    const { count: n, source, target, movable } = this.#input, o = this.#options, f = o.force, p = this.positions, mass = this.#mass;
    const old = this.oldForces; this.oldForces = this.#forces; this.#forces = old;
    const forces = this.#forces, history = this.oldForces;
    forces.fill(0);
    if (this.tree) {
      yield* this.tree.buildParts(p, mass, o.maxTreeDepth, sliced);
      const chunk = sliced ? (f.barnesHutTheta < .5 ? 256 : 1024) : n;
      let accelerated = !!this.kernel?.active;
      for (let begin = 0; accelerated && begin < n; begin += chunk) {
        if (sliced) yield;
        accelerated = this.kernel!.repulse(this.tree, p, forces, f.scalingRatio, f.barnesHutTheta, this.#maxRadius, begin, Math.min(n, begin + chunk));
      }
      // A trapped kernel publishes no unfinished forces. Replay the whole walk in JS.
      if (!accelerated) {
        this.kernel = undefined;
        for (let begin = 0; begin < n; begin += chunk) {
          if (sliced) yield;
          this.tree.repulse(p, mass, forces, f.scalingRatio, f.barnesHutTheta, movable, this.#radii, begin, Math.min(n, begin + chunk), this.#maxRadius);
        }
      }
    }
    else {
      for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
        if (sliced && j % 8192 === 0 && (j || i % 16 === 0)) yield;
        const dx = p[2 * i]! - p[2 * j]!, dy = p[2 * i + 1]! - p[2 * j + 1]!;
        let d = Math.sqrt(dx * dx + dy * dy), factor = 0;
        if (this.#radii) d = Math.max(d * .5, d - this.#radii[i]! - this.#radii[j]!);
        if (d > 0) factor = f.scalingRatio * mass[i]! * mass[j]! / (d * d);
        const x = dx * factor, y = dy * factor;
        forces[2 * i]! += x; forces[2 * i + 1]! += y; forces[2 * j]! -= x; forces[2 * j + 1]! -= y;
      }
    }
    for (let i = 0; i < n; i++) {
      const x = p[2 * i]!, y = p[2 * i + 1]!, distance = Math.sqrt(x * x + y * y);
      const gravity = distance > 0 ? f.gravity * mass[i]! / (f.strongGravityMode ? 1 : distance) : 0;
      forces[2 * i]! -= x * gravity; forces[2 * i + 1]! -= y * gravity;
    }
    const up = f.familyPull ? this.#input.up : undefined;
    let child = 0;
    // Link attraction and optional linear parent pull share the integrator, not degree mass.
    // CSR advances once per child: O(edges + notes + parents), never pairwise siblings.
    const acceleratedLinks = !f.linLogMode && this.kernel?.attract(forces, source.length, this.#compensation, f.outboundAttractionDistribution);
    if (!f.linLogMode && this.kernel && !acceleratedLinks) this.kernel = undefined;
    for (let e = acceleratedLinks ? source.length : 0; e < source.length + (up?.targets.length ?? 0); e++) {
      const family = e >= source.length, h = e - source.length;
      if (family) while (up!.offsets[child + 1]! <= h) child++;
      const a = family ? child : source[e]!, b = family ? up!.targets[h]! : target[e]!, x = p[2 * a]! - p[2 * b]!, y = p[2 * a + 1]! - p[2 * b + 1]!;
      const needDist = f.adjustSizes || f.linLogMode;
      const distance = needDist ? Math.sqrt(x * x + y * y) - (this.#radii ? this.#radii[a]! + this.#radii[b]! : 0) : 1;
      if (needDist && distance <= 0) continue;
      const factor = family ? -f.familyPull / Math.sqrt(this.#familyDegree![a]! * this.#familyDegree![b]!) : -this.#compensation * (f.linLogMode ? Math.log1p(distance) / distance : 1) / (f.outboundAttractionDistribution ? mass[a]! : 1);
      forces[2 * a]! += x * factor; forces[2 * a + 1]! += y * factor;
      forces[2 * b]! -= x * factor; forces[2 * b + 1]! -= y * factor;
    }
    // Larger neighbours pull only the smaller side. Sqrt-degree weights sum to
    // hubGravity per follower, so parallel edges and many hubs cannot amplify it.
    if (this.#hubMass) {
      const hubMass = this.#hubMass, sqrtMass = this.#sqrtMass!, hg = f.hubGravity;
      for (let e = 0; e < source.length; e++) {
        let a = source[e]!, b = target[e]!;
        const ma = mass[a]!, mb = mass[b]!;
        if (ma === mb) continue;
        if (ma > mb) { const t = a; a = b; b = t; }
        if (movable && !movable[a]) continue;
        const k = hg * sqrtMass[b]! / hubMass[a]!;
        forces[2 * a]! += (p[2 * b]! - p[2 * a]!) * k;
        forces[2 * a + 1]! += (p[2 * b + 1]! - p[2 * a + 1]!) * k;
      }
    }
    let movement = 0, moved = 0;
    for (let i = 0; i < n; i++) {
      if (movable && !movable[i]) continue;
      const dx = forces[2 * i]!, dy = forces[2 * i + 1]!;
      const ox = history[2 * i]!, oy = history[2 * i + 1]!;
      const swing = mass[i]! * Math.sqrt((ox - dx) ** 2 + (oy - dy) ** 2), traction = Math.sqrt((ox + dx) ** 2 + (oy + dy) ** 2) / 2;
      const invSwing = 1 + Math.sqrt(swing);
      // A balanced overlap node must be able to respond when its neighbours move.
      let speed = (f.adjustSizes && this.#convergence[i] === 0 ? 1 : this.#convergence[i]!) * Math.log1p(traction) / invSwing;
      this.#convergence[i] = Math.min(1, Math.sqrt(speed * (dx * dx + dy * dy) / invSwing));
      // Damping affects displacement only, not the convergence recurrence.
      if (f.adjustSizes) speed *= .3;
      const beforeX = p[2 * i]!, beforeY = p[2 * i + 1]!;
      p[2 * i] = beforeX + dx * speed / f.slowDown; p[2 * i + 1] = beforeY + dy * speed / f.slowDown;
      if (!Number.isFinite(p[2 * i]) || !Number.isFinite(p[2 * i + 1])) fail('Layout produced nonfinite positions; change force settings');
      movement += (p[2 * i]! - beforeX) ** 2 + (p[2 * i + 1]! - beforeY) ** 2; moved++;
    }
    this.iteration++; this.movement = Math.sqrt(movement / Math.max(1, moved));
    let extent = 0;
    for (const value of p) extent += value * value;
    // A budget ending is not convergence. Compensate step damping as well as
    // slowdown so tiny integration steps cannot manufacture a settled report.
    this.extent = Math.sqrt(extent / Math.max(1, n));
    this.looksDone = this.#visual?.(this.iteration, this.movement, this.extent, p) ?? false;
    const threshold = o.convergenceThreshold || .002 * this.extent;
    this.#quiet = this.movement * (o.convergenceThreshold ? 1 : f.slowDown / (f.adjustSizes ? .3 : 1)) <= threshold ? this.#quiet + 1 : 0;
  }
}
export function runLayout(input: LayoutInput, options: LayoutOptions): Float32Array {
  const solver = new LayoutSolver(input, options);
  while (!solver.done) solver.step();
  return solver.positions;
}
/** Bounded iteration tasks, independent streaming cadence, persistent history.
 * Iteration budgets (rather than wall-clock early exits) preserve determinism.
 * The worker remains terminable by the host deadline even within one iteration.
 */
export async function runLayoutStream(input: LayoutInput, options: LayoutOptions, every: number, emit: (p: Float32Array, iteration: number, total: number) => void, yieldNow: () => Promise<void>, buffer: (length: number) => Float32Array = length => new Float32Array(length), finished = (_settled: boolean, _steps: number, _looksDone: boolean) => {}, stopped = () => false, solver = new LayoutSolver(input, options), steps = solver.limit, offset = 0, wantsFrame?: (iteration: number) => boolean, endAtCheckpoint?: () => boolean): Promise<Float32Array> {
  if (!isInt(every) || every < 1) fail('Invalid layout stream cadence');
  const send = () => { const p = buffer(solver.positions.length); p.set(solver.positions); emit(p, solver.iteration, solver.limit); };
  if (!input.count) { finished(!stopped(), 0, false); return solver.positions; }
  // Stop can return the validated start, but never publish it as a settled frame.
  await yieldNow();
  let yieldedAt = performance.now();
  while (!solver.done && solver.iteration < steps && !stopped()) {
    if (!await solver.stepResponsive(yieldNow, stopped)) break;
    if (!solver.done && solver.iteration < steps && endAtCheckpoint?.()) break;
    const index = offset + solver.iteration;
    if (!solver.done && solver.iteration < steps && index % every === 0 && (!wantsFrame || wantsFrame(index))) send();
    // Small fast steps also admit Stop between batches. Large walks yield inside the step.
    if (!solver.done && solver.iteration < steps && (index % options.batchIterations === 0 || index % every === 0 || performance.now() - yieldedAt >= 8)) {
      await yieldNow(); if (stopped()) break; yieldedAt = performance.now();
    }
  }
  const visual = solver.looksDone && !(solver.settled && offset + solver.iteration === solver.limit);
  finished(!stopped() && solver.settled && !visual, solver.iteration, !stopped() && visual);
  return !solver.iteration && input.initial ? input.initial : solver.positions;
}
