import { MortonOrder } from './morton';
const ORDER_REFRESH = 8;
/** Borrowed numeric columns for the optional scalar kernel; never insertion authority. */
export interface KernelTree {
  owner: Int32Array; child: Int32Array; head: Int32Array; next: Int32Array;
  cx: Float64Array; cy: Float64Array; half: Float64Array;
  mass: Float64Array; mx: Float64Array; my: Float64Array;
  order?: Uint32Array;
}
/** Flat, reusable, threaded quadtree. No JS node/edge/cell objects.
 * Leaves at the precision/depth limit are mass buckets: coincident nodes cannot
 * cause unbounded subdivision (or an all-pairs walk through a giant bucket).
 */
export class BarnesHut {
  #capacity: number;
  #used = 0;
  #owner: Int32Array;
  #child: Int32Array;
  #head: Int32Array;
  #next: Int32Array;
  #cx: Float64Array;
  #cy: Float64Array;
  #half: Float64Array;
  #mass: Float64Array;
  #mx: Float64Array;
  #my: Float64Array;
  private queryOrder?: MortonOrder;
  #builds = 0;
  constructor(count: number) {
    this.#owner = new Int32Array(count);
    if (count >= 20000) this.queryOrder = new MortonOrder(count);
    this.#capacity = Math.max(16, count * 4 + 4);
    this.#child = new Int32Array(this.#capacity); this.#head = new Int32Array(this.#capacity); this.#next = new Int32Array(this.#capacity);
    this.#cx = new Float64Array(this.#capacity); this.#cy = new Float64Array(this.#capacity); this.#half = new Float64Array(this.#capacity);
    this.#mass = new Float64Array(this.#capacity); this.#mx = new Float64Array(this.#capacity); this.#my = new Float64Array(this.#capacity);
  }
  kernelStorage(): KernelTree {
    return { owner: this.#owner, child: this.#child, head: this.#head, next: this.#next, cx: this.#cx, cy: this.#cy, half: this.#half, mass: this.#mass, mx: this.#mx, my: this.#my, ...(this.queryOrder ? { order: this.queryOrder.indices } : {}) };
  }
  get usedCellCount(): number { return this.#used; }
  get orderRevision(): number { return Math.ceil(this.#builds / ORDER_REFRESH); }
  matchesKernelStorage(storage: KernelTree): boolean { return storage.child === this.#child && storage.order === this.queryOrder?.indices; }
  #allocate(cx: number, cy: number, half: number, next: number): number {
    const c = this.#used++;
    if (c === this.#capacity) {
      this.#capacity *= 2;
      const grow = <T extends Int32Array | Float64Array>(a: T): T => { const b = new (a.constructor as { new(length: number): T })(this.#capacity); b.set(a); return b; };
      this.#child = grow(this.#child); this.#head = grow(this.#head); this.#next = grow(this.#next);
      this.#cx = grow(this.#cx); this.#cy = grow(this.#cy); this.#half = grow(this.#half);
      this.#mass = grow(this.#mass); this.#mx = grow(this.#mx); this.#my = grow(this.#my);
    }
    this.#child[c] = -1; this.#head[c] = -1; this.#next[c] = next;
    this.#cx[c] = cx; this.#cy[c] = cy; this.#half[c] = half;
    this.#mass[c] = 0; this.#mx[c] = 0; this.#my[c] = 0;
    return c;
  }
  build(p: Float32Array, weights: Float32Array, depthLimit: number): void {
    this.buildParts(p, weights, depthLimit, false).next();
  }
  *buildParts(p: Float32Array, weights: Float32Array, depthLimit: number, sliced: boolean) {
    this.#used = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < p.length; i += 2) { minX = Math.min(minX, p[i]!); maxX = Math.max(maxX, p[i]!); minY = Math.min(minY, p[i + 1]!); maxY = Math.max(maxY, p[i + 1]!); }
    // Refresh before steps 1, 9, 17...; retained order affects locality, not forces.
    if (this.queryOrder && this.#builds++ % ORDER_REFRESH === 0) this.queryOrder.update(p, minX, minY, maxX, maxY);
    this.#allocate((minX + maxX) / 2, (minY + maxY) / 2, Math.max(maxX - minX, maxY - minY, 1e-6) / 2, -1);
    for (let i = 0; i < weights.length; i++) {
      if (sliced && i % 2048 === 0) yield;
      const x = p[2 * i]!, y = p[2 * i + 1]!, m = weights[i]!, xm = x * m, ym = y * m;
      let c = 0, depth = 0;
      while (true) {
        this.#mass[c]! += m; this.#mx[c]! += xm; this.#my[c]! += ym;
        let first = this.#child[c]!;
        if (first < 0) {
          const old = this.#head[c]!;
          if (old === -1) { this.#head[c] = i; this.#owner[i] = c; break; }
          if (old === -2) { this.#owner[i] = c; break; }
          if (depth >= depthLimit) {
            // Only aggregate at the depth limit: an early coincident pair must
            // not turn an entire coarse region into an unsplittable bucket.
            this.#head[c] = -2; this.#owner[i] = c; break;
          }
          first = this.#used; this.#child[c] = first;
          const h = this.#half[c]! / 2, cx = this.#cx[c]!, cy = this.#cy[c]!, nx = this.#next[c]!;
          for (let q = 0; q < 4; q++) this.#allocate(cx + (q & 1 ? h : -h), cy + (q & 2 ? h : -h), h, q < 3 ? first + q + 1 : nx);
          const ox = p[2 * old]!, oy = p[2 * old + 1]!, om = weights[old]!;
          const q = first + (ox >= cx ? 1 : 0) + (oy >= cy ? 2 : 0);
          this.#owner[old] = q; this.#head[q] = old; this.#mass[q] = om; this.#mx[q] = ox * om; this.#my[q] = oy * om;
        }
        c = first + (x >= this.#cx[c]! ? 1 : 0) + (y >= this.#cy[c]! ? 2 : 0); depth++;
      }
    }
    // Top-down pass (parent index < child index): normalize COM and thread past empty quadrants.
    const mass = this.#mass, mx = this.#mx, my = this.#my, child = this.#child, next = this.#next;
    for (let c = 0; c < this.#used; c++) {
      const m = mass[c]!;
      if (!m) continue;
      mx[c]! /= m; my[c]! /= m;
      const first = child[c]!;
      if (first >= 0) {
        let head = -1, prev = -1;
        for (let q = first; q < first + 4; q++) if (mass[q]!) {
          if (head < 0) head = q; else next[prev] = q;
          prev = q;
        }
        child[c] = head;
        if (prev >= 0) next[prev] = next[c]!;
      }
    }
  }
  /** Fixed nodes never read their own force, so a warm start only walks the tree for movable ones. */
  repulse(p: Float32Array, weights: Float32Array, forces: Float32Array, scaling: number, theta: number, movable?: Uint8Array, radii?: Float32Array, begin = 0, end = weights.length, maxRadius = radii?.reduce((a, b) => Math.max(a, b), 0) ?? 0): void {
    const theta2 = theta * theta, theta2s = radii ? theta2 * (1 + 1e-12) : theta2;
    const order = this.queryOrder?.indices;
    const mArr = this.#mass, mxArr = this.#mx, myArr = this.#my, chArr = this.#child, nxArr = this.#next, hdArr = this.#head, hArr = this.#half, cxArr = this.#cx, cyArr = this.#cy, ownArr = this.#owner;
    for (let q = begin; q < end; q++) {
      const i = order ? order[q]! : q;
      if (movable && !movable[i]) continue;
      const x = p[2 * i]!, y = p[2 * i + 1]!, m = weights[i]!, sm = scaling * m, own = ownArr[i]!, ri = radii ? radii[i]! : 0;
      let c = 0, fx = 0, fy = 0;
      while (c >= 0) {
        let mass = mArr[c]!;
        if (!mass) { c = nxArr[c]!; continue; }
        const ch = chArr[c]!;
        let dx = x - mxArr[c]!, dy = y - myArr[c]!, d2 = dx * dx + dy * dy;
        if (ch >= 0) {
          const h = hArr[c]!, h2 = 4 * h * h;
          if (h2 >= theta2s * d2 || (Math.abs(x - cxArr[c]!) <= h && Math.abs(y - cyArr[c]!) <= h)) { c = ch; continue; }
          if (radii) {
            const d = Math.sqrt(d2), gap = Math.max(d * .5, d - ri - maxRadius); d2 = gap * gap;
            if (h2 >= theta2 * d2) { c = ch; continue; }
          }
        } else if (c === own) {
          // Do not let a leaf exert a force on its own member.
          const other = mass - m;
          if (other <= 0) { c = nxArr[c]!; continue; }
          dx = (dx * mass) / other; dy = (dy * mass) / other; mass = other; d2 = dx * dx + dy * dy;
          if (radii) { const d = Math.sqrt(d2), gap = Math.max(d * .5, d - ri - maxRadius); d2 = gap * gap; }
        } else if (radii) {
          const hd = hdArr[c]!, d = Math.sqrt(d2), gap = Math.max(d * .5, d - ri - (hd >= 0 ? radii[hd]! : maxRadius)); d2 = gap * gap;
        }
        if (d2 > 0) { const factor = sm * mass / d2; fx += dx * factor; fy += dy * factor; }
        c = nxArr[c]!;
      }
      forces[2 * i] = fx; forces[2 * i + 1] = fy;
    }
  }
}
