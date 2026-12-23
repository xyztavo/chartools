#!/usr/bin/env node
// Deploys Chartools (static site + /api/chart) to Cloudflare Workers.
// Usage: node cloudflare/deploy.mjs
// Requires Wrangler authentication (npx wrangler login / cached OAuth token).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('.', import.meta.url)));
const root = resolve(here, '..');
const out = join(tmpdir(), 'chartools-cf-build');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'public'), { recursive: true });

const files = ['index.html'];
const dirs = ['css', 'js', 'assets', 'vendor'];
for (const file of files) cpSync(join(root, file), join(out, 'public', file));
for (const dir of dirs) cpSync(join(root, dir), join(out, 'public', dir), { recursive: true });
// Worker-only modules live next to worker.mjs (not in the public assets).
cpSync(join(root, 'shared'), join(out, 'shared'), { recursive: true });
cpSync(join(here, 'worker.mjs'), join(out, 'worker.mjs'));

writeFileSync(join(out, 'wrangler.jsonc'), `{
  "name": "chartools",
  "main": "worker.mjs",
  "compatibility_date": "2026-12-23",
  "workers_dev": true,
  "preview_urls": false,
  "routes": [
    { "pattern": "chartools.lunai.monster", "custom_domain": true }
  ],
  "assets": {
    "directory": "./public",
    "binding": "ASSETS",
    "run_worker_first": ["/api/*"]
  },
  "observability": { "enabled": true }
}
`);

console.log(`Staged Cloudflare build at ${out}`);
const result = spawnSync('npx', ['--yes', 'wrangler@latest', 'deploy'], {
  cwd: out,
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' }
});
process.exit(result.status ?? 1);
