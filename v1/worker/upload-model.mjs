// Dream API: uploads a G-Dream export (tools/export_web.py in the g-dream repo) into the MEDIA KV namespace: every file under model/<version>/, files over 20 MB in parts, then model/meta.json pointing at that version.
//   node upload-model.mjs <export folder> --local | --remote

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PART = 20 * 1024 * 1024;
const [dir, where] = process.argv.slice(2);
if (!dir || !['--local', '--remote'].includes(where)) {
  console.error('usage: node upload-model.mjs <export folder> --local|--remote');
  process.exit(2);
}
const target = where === '--local' ? ['--local', '--persist-to', '../Niepotrzebne/.wrangler-state'] : ['--remote'];
const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
const tmp = mkdtempSync(join(tmpdir(), 'gdream-kv-'));

function put(key, path, size) {
  execFileSync('npx', ['wrangler', 'kv', 'key', 'put', key, '--path', path, '--binding', 'MEDIA', '--metadata', JSON.stringify({ size }), ...target], { stdio: ['ignore', 'ignore', 'inherit'] });
  console.log(`${(size / 1e6).toFixed(1).padStart(6)} MB  ${key}`);
}

try {
  meta.parts = {};
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (name === 'meta.json' || name.startsWith('.') || !statSync(path).isFile()) continue;
    const size = statSync(path).size;
    if (size <= PART) {
      put(`model/${meta.version}/${name}`, path, size);
      continue;
    }
    const buf = readFileSync(path);
    const n = Math.ceil(size / PART);
    for (let i = 0; i < n; i++) {
      const part = join(tmp, `${name}.${i}`);
      const chunk = buf.subarray(i * PART, Math.min(size, (i + 1) * PART));
      writeFileSync(part, chunk);
      put(`model/${meta.version}/${name}.${i}`, part, chunk.byteLength);
    }
    meta.parts[name] = n;
  }
  const metaPath = join(tmp, 'meta.json');
  writeFileSync(metaPath, JSON.stringify(meta));
  put('model/meta.json', metaPath, statSync(metaPath).size);
  console.log(`model ${meta.version} is live`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
