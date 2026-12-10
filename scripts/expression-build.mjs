/** SPDX-License-Identifier: MIT
 * Pure modules shared by the host and Blob worker are packaged once. A static,
 * self-contained factory supplies identical functions to both realms without
 * eval, Function, dynamic imports, runtime fetches or external dependencies.
 * Only exports actually used by either bundle survive the discovery build.
 */
import { build } from 'esbuild';
import path from 'node:path';
const modules = ['core/expr/syntax', 'core/expr/engine', 'core/declaration', 'core/columns', 'core/layout-options', 'core/binary-layout', 'gpu-probe', 'layout-engine-policy', 'core/explore', 'core/group-projection', 'render-projection', 'core/derive', 'core/projection', 'core/scheduler', 'core/edge-hash'];
export async function expressionBuild(root = process.cwd()) {
  const registry = new Map(); let next = 0;
  for (const name of modules) {
    const file = path.resolve(root, `src/${name}.ts`);
    const inventory = await build({ absWorkingDir: root, entryPoints: [file], bundle: false, format: 'esm', write: false, metafile: true });
    registry.set(file, Object.values(inventory.metafile.outputs)[0].exports.map(name => ({ name, key: `x${next++}` })));
  }
  let core, factory, packed = false, items = [], workerItems = [];
  async function compile(needed, workerNeeded) {
    const selected = [...registry].map(([file, names]) => [file, names.filter(n => !needed || needed.has(n.key))]).filter(([, names]) => names.length);
    const flat = selected.flatMap(([, names]) => names);
    if (needed) {
      packed = true;
      workerItems = workerNeeded ? flat.filter(n => workerNeeded.has(n.key)) : flat;
      const wSet = new Set(workerItems);
      items = [...workerItems, ...flat.filter(n => !wSet.has(n))];
    } else items = flat;
    const out = packed ? `[${items.map(n => n.key).join(',')}]` : `{${items.map(n => n.key).join(',')}}`;
    const contents = selected.map(([file, names]) => `import {${names.map(n => `${n.name} as ${n.key}`).join(',')}} from ${JSON.stringify(file)};`).join('\n') + `\n__c=${out};`;
    core = await build({ absWorkingDir: root, stdin: { contents, resolveDir: root }, bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, target: 'es2022', charset: 'utf8', legalComments: 'none', metafile: true });
    const body = core.outputFiles[0].text.trim().replace(/^"use strict";\(\(\)=>\{/, '"use strict";').replace(/^\(\(\)=>\{/, '').replace(/\}\)\(\);$/, '').replace(/__c=(\[[^\]]*\]|\{[^}]*\});?$/, 'return $1');
    factory = `function(){${body}}`;
  }
  await compile();
  const plugin = worker => ({ name: 'shared-expression-core', setup(b) {
    b.onResolve({ filter: /expression-prelude(?:\.ts)?$/ }, () => ({ path: 'prelude', namespace: 'expression-core' }));
    b.onResolve({ filter: /^worker-prelude$/ }, () => ({ path: 'worker-prelude', namespace: 'expression-core' }));
    b.onResolve({ filter: /^\./ }, args => {
      if (args.namespace !== 'file') return;
      const file = path.resolve(path.dirname(args.importer), args.path.replace(/\.ts$/, '') + '.ts');
      return registry.has(file) ? { path: file, namespace: 'expression-core' } : undefined;
    });
    b.onLoad({ filter: /.*/, namespace: 'expression-core' }, args => {
      if (args.path === 'prelude') {
        const bind = packed ? `export const [${items.map(n => n.key).join(',')}] = factory();` : 'export const syntax = factory();';
        return { contents: `const factory=${factory}; ${bind} export const expressionPrelude=()=> 'const _=(' + factory.toString() + ')();\\n';`, loader: 'js' };
      }
      if (args.path === 'worker-prelude') return { contents: `export const [${workerItems.map(n => n.key).join(',')}] = _;`, loader: 'js' };
      if (packed) {
        const active = new Set((worker ? workerItems : items).map(n => n.key)), from = worker ? 'worker-prelude' : 'expression-prelude';
        const names = registry.get(args.path), kept = names.filter(n => active.has(n.key)), dropped = names.filter(n => !active.has(n.key));
        return { contents: [kept.length ? `export {${kept.map(n => `${n.key} as ${n.name}`).join(',')}} from '${from}';` : '', ...dropped.map(n => `export const ${n.name}=void 0;`)].join('\n'), loader: 'js' };
      }
      const source = worker ? '_' : 'syntax';
      return { contents: `${worker ? '' : "import {syntax} from 'expression-prelude';"}\n${registry.get(args.path).map(n => `export const ${n.name}=/* @__PURE__ */(()=>${source}.${n.key})();`).join('\n')}`, loader: 'js' };
    });
  }});
  return { plugin, get core() { return core; }, workerSource: () => `const _=(${factory})();\n`, async trim(outputs) {
    const pick = source => new Set([...source.matchAll(/\.(x\d+)\b/g)].map(m => m[1]));
    const workerNeeded = outputs[0] ? pick(outputs[0]) : undefined;
    const needed = new Set(outputs.flatMap(source => [...pick(source)]));
    if (!needed.size) throw new Error('Missing shared-core inventory');
    await compile(needed, workerNeeded);
  }};
}
