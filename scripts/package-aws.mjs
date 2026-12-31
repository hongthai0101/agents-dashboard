// Builds the self-contained Lambda Web Function package in .aws-build/.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const out = '.aws-build';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/server`, { recursive: true });
await build({
  entryPoints: ['server/index.ts'],
  outfile: `${out}/server/index.js`,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  minify: true,
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
cpSync('dist', `${out}/dist`, { recursive: true });
// The public template, and on your own machine your private configs. Nothing else that is kept in configs/.
cpSync('configs', `${out}/configs`, { recursive: true, filter: (f) => !/\.\w+$/.test(f) || f.endsWith('.json') });
writeFileSync(`${out}/package.json`, JSON.stringify({ name: 'mission-control', private: true, type: 'module', main: 'server/index.js' }, null, 2));
console.log(`Packaged ${out}/`);
