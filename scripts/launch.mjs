#!/usr/bin/env node
/**
 * Inicializador do KINO. Na primeira execução instala as dependências, compila, cria o comando
 * `kino` e oferece instalar o mpv. Depois de um `git pull`, atualiza o que mudou. Em seguida abre o app.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = path.join(ROOT, 'node_modules', '.kino-setup.json');
const LOG = path.join(ROOT, 'kino-setup.log');
const ENTRY = path.join(ROOT, 'apps', 'cli', 'dist', 'index.js');
const PACKAGES = ['packages/shared', 'packages/engine', 'apps/cli'];
const WINDOWS = process.platform === 'win32';

const say = (text) => process.stderr.write(`${text}\n`);

function fail(message) {
  say(`\n✖ ${message}`);
  process.exit(1);
}

function hash(files) {
  const sum = createHash('sha256');
  for (const file of files) sum.update(file).update('\0').update(fs.readFileSync(path.join(ROOT, file))).update('\0');
  return sum.digest('hex');
}

function sources() {
  return PACKAGES.flatMap((dir) => [
    `${dir}/tsconfig.json`,
    ...fs
      .readdirSync(path.join(ROOT, dir, 'src'), { recursive: true })
      .map((file) => `${dir}/src/${String(file).replaceAll('\\', '/')}`)
      .filter((file) => file.endsWith('.ts'))
      .sort(),
  ]);
}

function readStamp() {
  try {
    return JSON.parse(fs.readFileSync(STAMP, 'utf8'));
  } catch {
    return {};
  }
}

/** Roda o npm sem poluir o terminal: a saída vai para `kino-setup.log`. */
function npm(args) {
  const result = spawnSync(`npm ${args}`, {
    cwd: ROOT,
    shell: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  fs.appendFileSync(LOG, `\n> npm ${args}\n${result.stdout ?? ''}${result.stderr ?? ''}${result.error ?? ''}\n`);
  return result.status === 0;
}

/** Cria o comando `kino` para qualquer terminal. */
function createCommand() {
  if (!npm('link --no-audit --no-fund')) return false;
  if (WINDOWS) {
    // O PowerShell prefere o atalho .ps1, que a política padrão do Windows bloqueia; sem ele, usa o .cmd.
    const prefix = spawnSync('npm prefix -g', { shell: true, encoding: 'utf8' }).stdout?.trim();
    if (prefix) fs.rmSync(path.join(prefix, 'kino.ps1'), { force: true });
  }
  return true;
}

async function ensureMpv() {
  const { locateMpv } = await import(pathToFileURL(path.join(ROOT, 'packages', 'engine', 'dist', 'mpv', 'locateMpv.js')).href);
  const mpv = locateMpv(process.env.KINO_MPV_PATH || null);
  if (path.isAbsolute(mpv) ? fs.existsSync(mpv) : !spawnSync(mpv, ['--version'], { stdio: 'ignore' }).error) return;

  if (!WINDOWS) {
    say('! Falta o mpv, o player que abre os vídeos. Instale pelo gerenciador de pacotes (ex.: sudo apt install mpv).');
    return;
  }
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const answer = await rl.question('Falta o mpv, o player que abre os vídeos. Instalar agora? (S/n) ');
    rl.close();
    if (!/^n/i.test(answer.trim())) {
      const result = spawnSync('winget', ['install', '--id', 'shinchiro.mpv', '-e'], { stdio: 'inherit' });
      if (result.status === 0) return;
    }
  }
  say('! Para assistir, instale o mpv depois: winget install shinchiro.mpv');
}

async function prepare() {
  const done = readStamp();
  const deps = hash(['package-lock.json', 'package.json', ...PACKAGES.map((dir) => `${dir}/package.json`)]);
  const code = hash(['tsconfig.base.json', ...sources()]);
  if (done.deps === deps && done.code === code && fs.existsSync(ENTRY)) return;

  const first = !done.deps;
  fs.writeFileSync(LOG, '');
  say(first ? 'Preparando o KINO pela primeira vez. Leva um ou dois minutos.' : 'Atualizando o KINO…');
  if (done.deps !== deps) {
    say('  Baixando dependências…');
    if (!npm('install --no-save --include=dev --no-audit --no-fund')) {
      fail(`Não foi possível baixar as dependências. Verifique a internet e tente de novo.\n  Detalhes em ${LOG}`);
    }
  }
  say('  Compilando…');
  if (!npm('run build')) fail(`A compilação falhou. Detalhes em ${LOG}`);

  if (first) {
    say('  Criando o comando kino…');
    if (!createCommand()) say(`! Não foi possível criar o comando global. Continue abrindo por ${WINDOWS ? '.\\kino' : './kino.sh'} nesta pasta.`);
    await ensureMpv();
  }
  fs.writeFileSync(STAMP, JSON.stringify({ deps, code }));
  say(first ? '✔ Tudo pronto! Nas próximas vezes, digite kino em qualquer terminal.\n' : '✔ KINO atualizado.\n');
  if (first && process.stdin.isTTY && process.argv.length === 2) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    await rl.question('Aperte enter para abrir o KINO.');
    rl.close();
  }
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 10)) {
  fail(`O KINO precisa do Node.js 20.10 ou mais novo, e este é o ${process.versions.node}. Atualize em https://nodejs.org`);
}
await prepare();
await import(pathToFileURL(ENTRY).href);
