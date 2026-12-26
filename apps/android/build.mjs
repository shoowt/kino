import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Prepara o que o Gradle empacota: o motor em um arquivo só, a interface e as bibliotecas nativas.
 * O Node.js e o mpv para Android são baixados uma vez, com o conteúdo conferido, para `.deps`.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const DEPS = path.join(HERE, '.deps');
const OUT = path.join(HERE, 'app/build/kino');
const MODULES = path.join(ROOT, 'node_modules');
const ABIS = { 'arm64-v8a': 'android-arm64', 'armeabi-v7a': 'android-arm' };
const PACKS = [
  {
    name: 'node',
    url: 'https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip',
    sha256: 'bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af',
  },
  {
    name: 'mpv',
    url: 'https://repo1.maven.org/maven2/dev/jdtech/mpv/libmpv/1.1.0/libmpv-1.1.0.aar',
    sha256: '20fd972e70d8e73bf8900d911f3ae0eeae354606baeb0fe58caa1a6380e196aa',
  },
];

async function fetchPack({ name, url, sha256 }) {
  const dir = path.join(DEPS, `${name}-${sha256.slice(0, 12)}`);
  if (fs.existsSync(dir)) return dir;
  console.log(`Baixando ${path.basename(url)}…`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`${url} não confere com o esperado.`);
  const temp = `${dir}.tmp`;
  fs.rmSync(temp, { recursive: true, force: true });
  fs.mkdirSync(temp, { recursive: true });
  const zip = path.join(DEPS, `${name}.zip`);
  fs.writeFileSync(zip, bytes);
  // O `jar` vem com o JDK, que o Gradle já exige.
  const jar = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'jar') : 'jar';
  const { status, error } = spawnSync(jar, ['xf', zip], { cwd: temp, stdio: 'inherit' });
  if (status !== 0) throw error ?? new Error(`Não foi possível extrair ${name}.`);
  fs.rmSync(zip);
  fs.renameSync(temp, dir);
  return dir;
}

/** Módulos nativos: no Android ficam entre as bibliotecas do aplicativo, e o sistema as acha pelo nome. */
const NATIVE = { 'sodium-native': 'libkino_sodium.so', 'udx-native': 'libkino_udx.so' };
const nativeModules = {
  name: 'native-modules',
  setup(api) {
    api.onLoad({ filter: /[\\/](sodium-native|udx-native)[\\/]binding\.js$/ }, ({ path: file }) => {
      const name = NATIVE[/(sodium-native|udx-native)[\\/]binding\.js$/.exec(file)[1]];
      return { contents: `const addon = { exports: {} };\nprocess.dlopen(addon, (process.env.KINO_LIBS ?? '') + ${JSON.stringify(name)});\nmodule.exports = addon.exports;`, loader: 'js' };
    });
  },
};

/**
 * Os módulos nativos usam funções do Node, mas o Android só as oferece a outras bibliotecas quando a `libnode.so`
 * vem marcada como global (DF_1_GLOBAL). Esta função liga essa marca no arquivo.
 */
function markGlobal(library) {
  const wide = library[4] === 2;
  const word = (at) => (wide ? Number(library.readBigUInt64LE(at)) : library.readUInt32LE(at));
  const size = wide ? 8 : 4;
  const headers = word(wide ? 32 : 28);
  const [entry, count] = [library.readUInt16LE(wide ? 54 : 42), library.readUInt16LE(wide ? 56 : 44)];
  for (let header = headers; header < headers + entry * count; header += entry) {
    if (library.readUInt32LE(header) !== 2) continue;
    const start = word(header + (wide ? 8 : 4));
    const end = start + word(header + (wide ? 32 : 16));
    for (let at = start; at < end; at += size * 2) {
      if (word(at) !== 0x6ffffffb) continue;
      library.writeUInt32LE(library.readUInt32LE(at + size) | 2, at + size);
      return library;
    }
  }
  throw new Error('A libnode.so mudou de formato: não achei onde marcar que ela é global.');
}

/**
 * Os módulos nativos pedem a Node-API 10, e o Node 18 cai em vez de recusar. Como só usam funções que ele tem
 * (a montagem confere), o pedido sai do arquivo, e ele usa a versão 8.
 */
const nodeFunctions = (library) => [...library.toString('latin1').matchAll(/\0((?:napi|node_api|uv)_[a-z0-9_]+)(?=\0)/g)].map((match) => match[1]);
function withoutApiRequest(library, name, known) {
  const at = library.indexOf('\0node_api_module_get_api_version_v1\0');
  if (at >= 0) library.write('x', at + 1, 'latin1');
  const unknown = nodeFunctions(library).filter((used) => !used.startsWith('napi_register_module') && !known.has(used));
  if (unknown.length > 0) throw new Error(`${name} usa funções que o Node do Android não tem: ${unknown.join(', ')}`);
  return library;
}

const [node, mpv] = await Promise.all(PACKS.map(fetchPack));
fs.rmSync(OUT, { recursive: true, force: true });

const web = path.join(OUT, 'assets/kino/web');
fs.mkdirSync(web, { recursive: true });
const app = path.join(ROOT, 'apps/app');
for (const name of ['index.html', 'controls.html', 'kino.css', 'controls.css', 'archivo.woff2']) fs.copyFileSync(path.join(app, 'ui', name), path.join(web, name));
for (const name of fs.readdirSync(path.join(app, 'dist/ui'))) if (name.endsWith('.js')) fs.copyFileSync(path.join(app, 'dist/ui', name), path.join(web, name));
fs.copyFileSync(path.join(HERE, 'src/bridge.js'), path.join(web, 'bridge.js'));

await build({
  entryPoints: [path.join(HERE, 'src/main.ts')],
  outfile: path.join(OUT, 'assets/kino/main.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  define: { 'import.meta.url': '"file:///kino/main.cjs"' },
  nodePaths: [MODULES],
  plugins: [nativeModules],
  // O Node dentro de um aplicativo não confia em TMPDIR e usaria /tmp, que não existe no Android.
  banner: { js: "require('node:os').tmpdir = () => process.env.TMPDIR;" },
  legalComments: 'eof',
  logLevel: 'warning',
});

for (const [abi, prebuild] of Object.entries(ABIS)) {
  const libs = path.join(OUT, 'jniLibs', abi);
  fs.mkdirSync(libs, { recursive: true });
  const engine = markGlobal(fs.readFileSync(path.join(node, 'bin', abi, 'libnode.so')));
  fs.writeFileSync(path.join(libs, 'libnode.so'), engine);
  const known = new Set(nodeFunctions(engine));
  // `libplayer.so` é a ponte Java do pacote; o KINO tem a sua.
  for (const name of fs.readdirSync(path.join(mpv, 'jni', abi))) if (name !== 'libplayer.so') fs.copyFileSync(path.join(mpv, 'jni', abi, name), path.join(libs, name));
  for (const [module, library] of Object.entries(NATIVE)) {
    const dir = path.join(MODULES, module, 'prebuilds', prebuild);
    const file = fs.readdirSync(dir).find((name) => name.endsWith('.node'));
    fs.writeFileSync(path.join(libs, library), withoutApiRequest(fs.readFileSync(path.join(dir, file)), library, known));
  }
}
console.log('Pronto para o Gradle.');
