import { fail, isInt } from "./declaration";
/** Engine-owned knobs; no runtime or type dependency on the differential oracle. */
export interface ForceSettings {
  linLogMode: boolean;
  outboundAttractionDistribution: boolean;
  adjustSizes: boolean;
  /** All projection edges have unit weight, so this is reserved for weighted input. */
  edgeWeightInfluence: number;
  scalingRatio: number;
  strongGravityMode: boolean;
  gravity: number;
  /** Additional linear attraction along declared child-parent pairs; zero is off. */
  familyPull: number;
  hubGravity: number;
  slowDown: number;
  barnesHutOptimize: boolean;
  barnesHutTheta: number;
}
export interface LayoutOptions {
  /** Legacy generations without this field used the full iteration policy. */
  finishFully?: boolean;
  iterations: number;
  relaxIterations: number;
  initialRadius: number;
  seed: number;
  /** Maximum iterations in a worker task; does not affect the numerical result. */
  batchIterations: number;
  /** RMS movement in layout units; zero disables early convergence. */
  convergenceThreshold: number;
  convergenceIterations: number;
  /** Bound subdivision for coincident or nearly coincident coordinates. */
  maxTreeDepth: number;
  nodeRadius: number;
  /** Legacy settings/cache field; overlap mode no longer clips force magnitude. */
  maxForce: number;
  force: ForceSettings;
}
export const DEFAULT_LAYOUT: LayoutOptions = {
  finishFully: false, iterations: 100, relaxIterations: 30, initialRadius: 100, seed: 1,
  batchIterations: 5, convergenceThreshold: 0, convergenceIterations: 3,
  maxTreeDepth: 32, nodeRadius: 1, maxForce: 10,
  force: { linLogMode: false, outboundAttractionDistribution: false, adjustSizes: false,
    edgeWeightInfluence: 1, scalingRatio: 2, strongGravityMode: false, gravity: 1, familyPull: 0, hubGravity: 2,
    slowDown: 1, barnesHutOptimize: true, barnesHutTheta: 1.2 },
};
export const VISUAL_STRIDE = 16;
export const usesVisualStop = (o: LayoutOptions) => o.finishFully === false && !o.convergenceThreshold && o.iterations >= 4 * VISUAL_STRIDE;
/** Omit disabled forces; the active overlap solver has its own numerical revision. */
export function layoutIdentity(options: LayoutOptions) {
  const { familyPull, hubGravity, ...force } = options.force;
  const { finishFully, ...numerics } = options;
  return { ...numerics, ...(usesVisualStop(options) ? { visualStop: 2 } : {}), ...(force.adjustSizes ? { overlap: 2 } : {}), force: { ...force, ...(familyPull ? { familyPull } : {}), ...(hubGravity ? { hubGravity } : {}) } };
}
export function validateLayout(options: LayoutOptions): void {
  for (const key of Object.keys(options)) if (!Object.hasOwn(DEFAULT_LAYOUT, key)) fail(`Unknown layout setting: ${key}`);
  for (const key of 'iterations relaxIterations batchIterations convergenceIterations maxTreeDepth'.split(' ') as ('iterations' | 'relaxIterations' | 'batchIterations' | 'convergenceIterations' | 'maxTreeDepth')[])
    if (!isInt(options[key]) || options[key] < 1) fail(`Invalid layout.${key}`);
  if (options.maxTreeDepth > 52) fail('layout.maxTreeDepth exceeds floating point precision');
  for (const key of ['initialRadius', 'maxForce'] as const) if (!Number.isFinite(options[key]) || options[key] <= 0) fail(`Invalid layout.${key}`);
  for (const key of ['convergenceThreshold', 'nodeRadius'] as const) if (!Number.isFinite(options[key]) || options[key] < 0) fail(`Invalid layout.${key}`);
  if (options.finishFully !== undefined && typeof options.finishFully !== 'boolean') fail('Invalid layout.finishFully');
  if (!isInt(options.seed)) fail('Invalid layout.seed');
  if (!options.force || typeof options.force !== 'object') fail('force is required');
  for (const key of Object.keys(options.force)) if (!Object.hasOwn(DEFAULT_LAYOUT.force, key)) fail(`Unknown force setting: ${key}`);
  if (options.force.hubGravity > 10) fail('Invalid force.hubGravity');
  if (options.force.familyPull > 10) fail('Invalid force.familyPull');
  for (const [key, value] of Object.entries(DEFAULT_LAYOUT.force)) {
    const actual = options.force[key as keyof ForceSettings];
    if (typeof value === 'boolean' ? typeof actual !== 'boolean' : typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0 || (['scalingRatio', 'slowDown', 'barnesHutTheta'].includes(key) && actual === 0)) fail(`Invalid force.${key}`);
  }
}
