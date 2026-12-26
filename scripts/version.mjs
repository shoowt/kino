#!/usr/bin/env node
// Troca a versão do KINO em todos os lugares: node scripts/version.mjs 0.3.0
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const next = process.argv[2] ?? '';
if (!/^\d+\.\d+\.\d+$/.test(next)) {
  console.error('Informe a versão no formato 1.2.3');
  process.exit(1);
}
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
for (const file of ['package.json', 'packages/shared/package.json', 'packages/engine/package.json', 'apps/cli/package.json', 'apps/app/package.json']) {
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/("version": |"@kino\/\w+": )"[\d.]+"/g, `$1"${next}"`));
}
const source = 'packages/engine/src/version.ts';
fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace(/VERSION = '[\d.]+'/, `VERSION = '${next}'`));
const { status } = spawnSync('npm install --package-lock-only --no-audit --no-fund', { shell: true, stdio: 'inherit' });
if (status === 0) console.log(`KINO ${next}`);
process.exit(status ?? 1);
