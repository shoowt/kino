#!/usr/bin/env node
/**
 * Inicializador do KINO. Na primeira execução instala as dependências, compila, cria o comando
 * `kino` e oferece instalar o mpv. Depois de atualizar o código, prepara o que mudou. Em seguida abre a janela
 * do KINO ou, com um subcomando como `kino terminal`, o KINO no próprio terminal.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = path.join(ROOT, 'node_modules', '.kino-setup.json');
const LOG = path.join(ROOT, 'kino-setup.log');
const ENTRY = path.join(ROOT, 'apps', 'cli', 'dist', 'index.js');
const APP = path.join(ROOT, 'apps', 'app');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron');
/** Tempo em que uma janela que não consegue abrir já teria fechado. */
const APP_START_MS = 2_500;
const PACKAGES = ['packages/shared', 'packages/engine', 'apps/cli', 'apps/app'];
const WINDOWS = process.platform === 'win32';
const INTERACTIVE = process.stdin.isTTY === true;
/** Opções do próprio inicializador, usadas pelos instaladores e por `kino atualizar`. */
const PREPARE_ONLY = process.argv[2] === '--preparar';
/** `kino` sozinho abre a janela; sem tela, como por SSH, fica no terminal. */
const HAS_SCREEN = process.platform === 'linux' ? Boolean(process.env.DISPLAY) : !process.env.SSH_CONNECTION;
const OPEN_APP = process.argv[2] === 'app' || (process.argv.length === 2 && HAS_SCREEN);
/** Quem abriu o KINO inteiro, e não um comando direto como `kino popular`, pode responder perguntas. */
const BROWSING = process.argv.length === 2 || (process.argv.length === 3 && ['app', 'terminal', 'menu'].includes(process.argv[2]));
const UPDATE = ['atualizar', 'update'].includes(process.argv[2]);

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
      .filter((file) => /\.c?ts$/.test(file))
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

/** Grava um atalho nosso; não substitui um arquivo `kino` de outro programa. */
function writeShortcut(file, content) {
  if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes('Atalho do KINO')) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  return true;
}

function inPath(dir) {
  const same = (entry) => (WINDOWS ? path.resolve(entry).toLowerCase() === dir.toLowerCase() : path.resolve(entry) === dir);
  return (process.env.PATH ?? '').split(path.delimiter).some((entry) => entry && same(entry));
}

/**
 * Cria o comando `kino` para qualquer terminal, sem pedir senha de administrador.
 * Retorna uma orientação a mostrar ou `null` se o comando já funciona neste terminal.
 */
function createCommand() {
  const manual = `Para abrir, use ${WINDOWS ? '.\\kino' : './kino.sh'} em ${ROOT}`;
  try {
    if (WINDOWS) {
      // Esta pasta do usuário já vem no PATH do Windows 10 e 11.
      const dir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WindowsApps');
      // O cmd lê o arquivo na codificação antiga do Windows: evita gravar acentos, comuns no nome do usuário.
      const home = os.homedir();
      const inHome = ROOT.toLowerCase().startsWith(`${home.toLowerCase()}\\`);
      const root = inHome ? `%USERPROFILE%${ROOT.slice(home.length).replaceAll('%', '%%')}` : ROOT.replaceAll('%', '%%');
      const utf8 = /[^\x20-\x7e]/.test(root) ? '@chcp 65001 >nul\r\n' : '';
      const content = `@rem Atalho do KINO\r\n${utf8}@call "${root}\\kino.cmd" %*\r\n`;
      return inPath(dir) && writeShortcut(path.join(dir, 'kino.cmd'), content) ? null : manual;
    }
    const dir = path.join(os.homedir(), '.local', 'bin');
    const target = `'${path.join(ROOT, 'kino.sh').replaceAll("'", "'\\''")}'`;
    if (!writeShortcut(path.join(dir, 'kino'), `#!/bin/sh\n# Atalho do KINO\nexec ${target} "$@"\n`)) return manual;
    if (inPath(dir)) return null;
    const line = '\n# Comandos instalados pelo usuário (adicionado pelo KINO)\nexport PATH="$HOME/.local/bin:$PATH"\n';
    const shell = path.basename(process.env.SHELL ?? 'bash');
    if (shell !== 'bash' && shell !== 'zsh') return `Adicione ${dir} ao PATH para usar o comando kino. ${manual}`;
    const rc = path.join(os.homedir(), `.${shell}rc`);
    const current = fs.existsSync(rc) ? fs.readFileSync(rc, 'utf8') : '';
    if (!current.includes('(adicionado pelo KINO)')) fs.appendFileSync(rc, line);
    return 'Abra um terminal novo para usar o comando kino.';
  } catch (err) {
    fs.appendFileSync(LOG, `\nComando global: ${err.message}\n`);
    return manual;
  }
}

function hasProgram(name) {
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, name)));
}

/** Comandos que instalam o mpv neste sistema, em ordem; vazio se não há gerenciador conhecido. */
function mpvInstallers() {
  if (WINDOWS) return [['winget', 'install', '--id', 'shinchiro.mpv', '-e', '--accept-source-agreements', '--accept-package-agreements']];
  if (process.platform === 'darwin') return hasProgram('brew') ? [['brew', 'install', 'mpv']] : [];
  const root = process.getuid() === 0 ? [] : ['sudo'];
  if (root.length > 0 && !hasProgram('sudo')) return [];
  const known = [
    ['apt-get', ['apt-get', 'update'], ['apt-get', 'install', '-y', 'mpv']],
    ['dnf', ['dnf', 'install', '-y', 'mpv']],
    ['pacman', ['pacman', '-S', '--needed', '--noconfirm', 'mpv']],
    ['zypper', ['zypper', '--non-interactive', 'install', 'mpv']],
    ['apk', ['apk', 'add', 'mpv']],
  ];
  const found = known.find(([program]) => hasProgram(program));
  return found ? found.slice(1).map((command) => [...root, ...command]) : [];
}

async function mpvMissing() {
  const { locateMpv } = await import(pathToFileURL(path.join(ROOT, 'packages', 'engine', 'dist', 'mpv', 'locateMpv.js')).href);
  const mpv = locateMpv(process.env.KINO_MPV_PATH || null);
  return path.isAbsolute(mpv) ? !fs.existsSync(mpv) : Boolean(spawnSync(mpv, ['--version'], { stdio: 'ignore' }).error);
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

/** Oferece instalar o mpv se faltar. Pergunta uma vez só: a recusa fica registrada. */
async function ensureMpv() {
  const stamp = readStamp();
  if (stamp.mpvDeclined || !(await mpvMissing())) return;
  const commands = mpvInstallers();
  const last = commands.at(-1)?.join(' ');
  if (INTERACTIVE && last) {
    if (/^n/i.test(await ask('Falta o mpv, o player que abre os vídeos. Instalar agora? (S/n) '))) {
      fs.writeFileSync(STAMP, JSON.stringify({ ...stamp, mpvDeclined: true }));
    } else {
      for (const [program, ...args] of commands) spawnSync(program, args, { stdio: 'inherit' });
      if (!(await mpvMissing())) {
        say('✔ mpv instalado.');
        return;
      }
      say('✖ A instalação do mpv não terminou.');
    }
  }
  say(`! Para assistir, instale o mpv: ${last ?? 'https://mpv.io/installation'}`);
}

/** O Electron, que desenha a janela, só é baixado por quem a usa. */
function ensureElectron() {
  const read = (...file) => {
    try {
      return fs.readFileSync(path.join(ELECTRON, ...file), 'utf8').trim();
    } catch {
      return null;
    }
  };
  const wanted = JSON.parse(read('package.json') ?? '{}').version;
  if (read('dist', 'version')?.replace(/^v/, '') === wanted && read('path.txt')) return;
  say('Baixando a janela do KINO, uns 150 MB. É só na primeira vez.');
  const result = spawnSync(process.execPath, [path.join(ELECTRON, 'install.js')], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  fs.appendFileSync(LOG, `\n> electron ${wanted}\n${result.stdout ?? ''}${result.stderr ?? ''}\n`);
  if (result.status !== 0) fail(`Não foi possível baixar a janela. Verifique a internet e tente de novo, ou use: kino terminal\n  Detalhes em ${LOG}`);
}

/**
 * Alguns Linux, como o Ubuntu 24.04, não deixam um programa comum criar a área isolada do Chromium.
 * O próprio Electron traz um auxiliar para isso, que precisa pertencer ao administrador.
 */
async function ensureSandbox() {
  if (process.platform !== 'linux') return true;
  const setting = (name) => {
    try {
      return fs.readFileSync(`/proc/sys/${name}`, 'utf8').trim();
    } catch {
      return null;
    }
  };
  if (setting('kernel/apparmor_restrict_unprivileged_userns') !== '1' && setting('kernel/unprivileged_userns_clone') !== '0') return true;
  const helper = path.join(ELECTRON, 'dist', 'chrome-sandbox');
  const ready = () => {
    const { uid, mode } = fs.statSync(helper);
    return uid === 0 && (mode & 0o4000) !== 0;
  };
  if (ready()) return true;
  if (!INTERACTIVE || !hasProgram('sudo')) return false;
  if (/^n/i.test(await ask('Para abrir a janela, este Linux pede uma autorização de administrador, uma vez só. Autorizar agora? (S/n) '))) return false;
  spawnSync('sudo', ['chown', 'root:root', helper], { stdio: 'inherit' });
  spawnSync('sudo', ['chmod', '4755', helper], { stdio: 'inherit' });
  return ready();
}

/** Abre a janela e devolve o terminal. Retorna `false` se ela fechou com erro logo ao abrir. */
async function openApp() {
  const env = { ...process.env, KINO_NODE: process.execPath };
  delete env.ELECTRON_RUN_AS_NODE;
  const program = path.join(ELECTRON, 'dist', fs.readFileSync(path.join(ELECTRON, 'path.txt'), 'utf8').trim());
  const log = fs.openSync(LOG, 'a');
  const child = spawn(program, [APP], { cwd: ROOT, env, detached: true, stdio: ['ignore', log, log] });
  const failed = await new Promise((resolve) => {
    child.once('error', () => resolve(true));
    child.once('exit', (code) => resolve(code !== 0));
    setTimeout(() => resolve(false), APP_START_MS);
  });
  child.unref();
  return !failed;
}

/** Baixa a versão mais nova com o mesmo instalador da primeira vez, que também prepara o que mudou. */
function update() {
  const env = { ...process.env, KINO_DIR: ROOT };
  const result = WINDOWS
    ? spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "& (Join-Path $env:KINO_DIR 'install.ps1'); exit $LASTEXITCODE"], { stdio: 'inherit', env })
    : spawnSync('sh', [path.join(ROOT, 'install.sh')], { stdio: 'inherit', env });
  process.exit(result.status ?? 1);
}

async function prepare() {
  const done = readStamp();
  const deps = hash(['package-lock.json', 'package.json', ...PACKAGES.map((dir) => `${dir}/package.json`)]);
  const code = hash(['tsconfig.base.json', ...sources()]);
  if (done.deps === deps && done.code === code && fs.existsSync(ENTRY) && fs.existsSync(path.join(APP, 'dist', 'main', 'main.js'))) return null;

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

  let hint = null;
  if (first) {
    say('  Criando o comando kino…');
    hint = createCommand();
  }
  fs.writeFileSync(STAMP, JSON.stringify({ ...done, deps, code }));
  return first ? `✔ Tudo pronto! ${hint ?? 'Digite kino em qualquer terminal.'}\n` : '✔ KINO atualizado.\n';
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 10)) {
  fail(`O KINO precisa do Node.js 20.10 ou mais novo, e este é o ${process.versions.node}. Atualize em https://nodejs.org`);
}
if (UPDATE) update();
const done = await prepare();
if (done || PREPARE_ONLY || BROWSING) await ensureMpv();
if (done) say(done);
if (PREPARE_ONLY) {
  if (!done) {
    // Refaz o comando: a pasta pode ter mudado de lugar.
    const hint = createCommand();
    say(`✔ O KINO já está atualizado.${hint ? ` ${hint}` : ''}`);
  }
  process.exit(0);
}
if (OPEN_APP) {
  ensureElectron();
  if ((await ensureSandbox()) && (await openApp())) process.exit(0);
  say(`✖ A janela do KINO não abriu. Detalhes em ${LOG}\n  O KINO também funciona no terminal: kino terminal`);
  process.exit(1);
}
if (done && INTERACTIVE && BROWSING) await ask('Aperte enter para abrir o KINO.');
await import(pathToFileURL(ENTRY).href);
