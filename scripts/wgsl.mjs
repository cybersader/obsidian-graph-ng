import { readFile } from 'node:fs/promises';
/** Explicit shader-private identifiers only. Entry points, override SHIFT, WGSL
 * builtins/keywords and .xyzw swizzles retain their original spellings. */
const sharedWgsl = [
  'Cell', 'Params', 'bounds', 'moment', 'links', 'cells', 'scaling', 'theta2',
  'maxRadius', 'adjust', 'gravity', 'slowdown', 'strong', 'linlog', 'groups', 'mode',
  'threshold', 'moved', 'pad',
];
const localWgsl = new Set([
  'Neighbor', 'other', 'coefficient', 'hub', 'linear', 'nodes', 'keys',
  'parents', 'ropes', 'spread', 'delta', 'inputKeys', 'outputKeys', 'histogram', 'prefix',
  'counts', 'digit', 'forces', 'history', 'offsets', 'neighbours', 'movable', 'reductions',
  'status', 'sums', 'next', 'normalized', 'direction', 'minimum', 'maximum', 'prefixLength',
  'split', 'middle', 'first', 'last', 'left', 'right', 'range', 'sameKey', 'side', 'bits',
  'pile', 'start', 'escape', 'depth', 'parent', 'link', 'previous', 'rank', 'visits', 'cell',
  'mass', 'leaf', 'center', 'radius', 'contains', 'width', 'node', 'distance',
  'factor', 'swing', 'traction', 'root', 'convergence', 'speed', 'nextConvergence', 'position',
  'movement', 'extent', 'quiet', 'bin', 'sum', 'base', 'gap', 'old', 'key',
  // Keep `length` (builtin) and `group` (@group attribute) unchanged.
]);
const shortName = i => i < 26 ? String.fromCharCode(65 + i) : String.fromCharCode(65 + Math.floor(i / 26) - 1) + String.fromCharCode(65 + i % 26);
const sharedMap = Object.fromEntries(sharedWgsl.map((name, i) => [name, shortName(i)]));
const wgslTokens = [
  '@builtin(global_invocation_id)', '@builtin(local_invocation_id)', '@builtin(workgroup_id)',
  '@compute @workgroup_size(256)fn ', '@compute @workgroup_size(64)fn ',
  'var<storage,read_write>', 'var<storage,read>', '@group(0)@binding(', 'workgroupBarrier();',
];
const idPattern = /\b[A-Za-z_]\w*\b/g;
const mark = i => '#' + i;
/** Minify static WGSL without inner gzip so outer bundle gzip can compress it directly. */
export function minifyWgsl(source) {
  if (/[#~]/.test(source)) throw new Error('WGSL_SENTINEL_COLLISION');
  const raw = source.split('\n// --- module ---\n');
  const stripped = raw.map(part => part.split('\n').map(l => l.replace(/\/\/.*$/, '').trim()).filter(Boolean).join('\n'));
  const all = stripped.join('\n');
  const identifiers = new Set(all.match(idPattern) ?? []);
  for (const m of all.matchAll(/@compute\b[^{]*\bfn\s+([A-Za-z_]\w*)|\boverride\s+([A-Za-z_]\w*)/g)) {
    const pub = m[1] || m[2];
    if (Object.hasOwn(sharedMap, pub) || localWgsl.has(pub)) throw new Error('WGSL_PUBLIC_NAME_RENAME');
  }
  const renamed = stripped.map((part, idx) => {
    const map = { ...sharedMap };
    let next = sharedWgsl.length;
    if (idx > 0) for (const m of part.matchAll(idPattern)) if (localWgsl.has(m[0]) && !Object.hasOwn(map, m[0])) map[m[0]] = shortName(next++);
    if (Object.values(map).some(name => identifiers.has(name))) throw new Error('WGSL_PRIVATE_NAME_COLLISION');
    return part.replace(idPattern, name => Object.hasOwn(map, name) ? map[name] : name)
      .replace(/\s+/g, ' ').replace(/ ?([{}();,=+\-*\/<>?:!&|[\]]) ?/g, '$1');
  });
  let packed = renamed.join('~');
  for (let i = 0; i < wgslTokens.length; i++) packed = packed.replaceAll(wgslTokens[i], mark(i));
  return packed;
}
// Pure static string expansion of repository-owned WGSL; no DecompressionStream or eval.
export const wgsl = { name: 'layout-wgsl', setup(build) {
  build.onLoad({ filter: /webgpu-layout-shaders\.ts$/ }, async () => {
    const asset = new URL('../src/webgpu-layout.wgsl', import.meta.url);
    const packed = minifyWgsl(await readFile(asset, 'utf8'));
    return { contents: `const T=${JSON.stringify(wgslTokens)};export const shaderSource=async()=>{let s=${JSON.stringify(packed)};for(let i=T.length;i--;)s=s.replaceAll('#'+i,T[i]);return s};`, watchFiles: [asset.pathname] };
  });
} };
