#!/usr/bin/env node
import { VERSION } from '@kino/engine';
import { parseArgs } from 'node:util';
import pc from 'picocolors';
import { addAddon, manageAddons, printAddons, removeAddon } from './commands/addons.js';
import { catalogs, info, play, search, showGenres, showList } from './commands/browse.js';
import { CliError, createContext, disposeContext, type Ctx } from './context.js';
import { parseType, type ListName } from './flows/catalogs.js';
import { friendsCommand } from './flows/friends.js';
import { mainMenu } from './flows/menu.js';
import { hostRoom, joinRoom, roomMenu } from './flows/room.js';
import { releaseKeyboard } from './ui/keyboard.js';
import { clearScreen, flushNotices, usedScreens } from './ui/prompt.js';
import { errorLine, isInteractive } from './ui/term.js';

const HELP = `${pc.bold('KINO')} — filmes e séries no terminal com addons do Stremio

${pc.bold('Uso')}
  kino                               abrir a janela do KINO
  kino terminal                      menu interativo, aqui no terminal
  kino popular  [filmes|series]      populares          ${pc.dim('(aliases: populares, pop)')}
  kino rated    [filmes|series]      mais bem avaliados ${pc.dim('(aliases: avaliados, top)')}
  kino new      [filmes|series]      lançamentos        ${pc.dim('(aliases: lancamentos, novos)')}
  kino search   <termo>              buscar             ${pc.dim('(alias: buscar)')}
  kino play     <id|termo>           abrir e assistir   ${pc.dim('(ex.: kino play tt0903747 -s 1 -e 1)')}
  kino play     <link>               assistir um vídeo de um site
  kino info     <id>                 detalhes de um título
  kino generos  [filmes|series]      gêneros disponíveis para -g
  kino catalogos                     catálogos de todos os addons
  kino catalogo <n>                  abrir um catálogo da lista
  kino sala                          assistir junto    ${pc.dim('(criar uma sala ou entrar em uma)')}
  kino sala criar                    criar uma sala e receber o código
  kino sala entrar <código>          entrar na sala de alguém ${pc.dim('(alias: kino entrar <código>)')}
  kino amigos                        ver amigos e chamar para assistir
  kino amigos codigo                 mostrar o seu código de amigo
  kino amigos add <código>           adicionar um amigo
  kino amigos nome <apelido>         trocar o seu apelido
  kino amigos remover <nome>         remover um amigo
  kino addons                        listar addons      ${pc.dim('(interativo no terminal)')}
  kino addons add <url>              instalar addon (manifest.json ou stremio://)
  kino addons remove <n|url|nome>    remover addon
  kino atualizar                     baixar a versão mais nova do KINO

${pc.bold('Opções')}
  -t, --type <filmes|series>   filtrar por tipo
  -g, --genre <gênero>         filtrar por gênero (inglês ou português: terror, comedia…)
  -y, --year <ano>             ano para "new" (padrão: o mais recente)
  -s, --season <n>             temporada (play)
  -e, --episode <n>            episódio (play)
      --name <nome>            seu nome na sala (padrão: o usuário do computador)
  -n, --limit <n>              máximo de resultados (padrão 20 em listas impressas)
  -l, --list                   só imprimir a lista, sem menu interativo
      --json                   saída em JSON
  -v, --verbose                mostrar logs do motor no terminal
  -h, --help                   esta ajuda

${pc.bold('No player')}
  espaço pausar · ←/→ 10s · j/l 1min · ↑/↓ volume · m mudo · a áudio · s legenda · f tela cheia · n próximo · u link · q sair
`;

const LIST_ALIASES: Record<string, ListName> = {
  popular: 'popular',
  populares: 'popular',
  pop: 'popular',
  rated: 'rated',
  avaliados: 'rated',
  top: 'rated',
  new: 'new',
  novos: 'new',
  lancamentos: 'new',
  'lançamentos': 'new',
};

function parseCli() {
  return parseArgs({
    allowPositionals: true,
    options: {
      type: { type: 'string', short: 't' },
      genre: { type: 'string', short: 'g' },
      year: { type: 'string', short: 'y' },
      season: { type: 'string', short: 's' },
      episode: { type: 'string', short: 'e' },
      limit: { type: 'string', short: 'n' },
      name: { type: 'string' },
      list: { type: 'boolean', short: 'l', default: false },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', default: false },
    },
  });
}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new CliError(`--${name} deve ser um número inteiro.`);
  return n;
}

async function run(ctx: Ctx, command: string | undefined, args: string[], values: ReturnType<typeof parseCli>['values']): Promise<void> {
  const limit = positiveInt(values.limit, 'limit') ?? (ctx.flags.list || ctx.flags.json || !isInteractive ? 20 : 100);
  const typeFromFlag = parseType(values.type);

  if (command === undefined || command === 'terminal' || command === 'menu') {
    if (!isInteractive) {
      console.log(HELP);
      return;
    }
    await mainMenu(ctx);
    return;
  }

  const list = LIST_ALIASES[command];
  if (list) {
    await showList(ctx, list, { type: typeFromFlag ?? parseType(args[0]), genre: values.genre, year: values.year, limit });
    return;
  }

  switch (command) {
    case 'search':
    case 'buscar':
    case 'busca': {
      const query = args.join(' ').trim();
      if (!query) throw new CliError('Informe o que buscar: kino search <termo>');
      await search(ctx, query, { type: typeFromFlag, limit });
      return;
    }
    case 'play':
    case 'assistir': {
      const target = args.join(' ').trim();
      if (!target) throw new CliError('Informe um id do IMDb ou um título: kino play <id|termo>');
      await play(ctx, target, {
        type: typeFromFlag,
        season: positiveInt(values.season, 'season'),
        episode: positiveInt(values.episode, 'episode'),
      });
      return;
    }
    case 'info': {
      if (!args[0]) throw new CliError('Informe o id: kino info <id>');
      await info(ctx, args[0], typeFromFlag);
      return;
    }
    case 'generos':
    case 'gêneros':
    case 'genres':
      showGenres(ctx, typeFromFlag ?? parseType(args[0]));
      return;
    case 'catalogos':
    case 'catálogos':
    case 'catalogs':
      await catalogs(ctx, undefined, { genre: values.genre, limit });
      return;
    case 'catalogo':
    case 'catálogo':
    case 'catalog':
      if (!args[0]) throw new CliError('Informe o número do catálogo: kino catalogo <n>');
      await catalogs(ctx, args[0], { genre: values.genre, limit });
      return;
    case 'sala':
    case 'room':
    case 'entrar':
    case 'join': {
      if (!isInteractive) throw new CliError('As salas precisam de um terminal interativo.');
      const isJoin = command === 'entrar' || command === 'join';
      const [sub, ...rest] = isJoin ? ['entrar', ...args] : args;
      if (sub === undefined) await roomMenu(ctx, values.name);
      else if (sub === 'criar' || sub === 'create') {
        await hostRoom(ctx, values.name);
        if (ctx.engine.room) await mainMenu(ctx);
      } else if (sub === 'entrar' || sub === 'join') await joinRoom(ctx, rest.join('') || undefined, values.name);
      else throw new CliError(`Subcomando desconhecido: sala ${sub}`);
      return;
    }
    case 'amigos':
    case 'amigo':
    case 'friends':
      await friendsCommand(ctx, args, values.name, isInteractive && !ctx.flags.list && !ctx.flags.json);
      // Uma sala aberta pela lista de amigos continua no menu.
      if (ctx.engine.room) await mainMenu(ctx);
      return;
    case 'addons':
    case 'addon': {
      const [sub, ...rest] = args;
      if (sub === 'add' || sub === 'install' || sub === 'instalar') {
        if (!rest[0]) throw new CliError('Informe a URL: kino addons add <url>');
        await addAddon(ctx, rest[0]);
      } else if (sub === 'remove' || sub === 'rm' || sub === 'remover') {
        if (!rest[0]) throw new CliError('Informe o addon: kino addons remove <n|url|nome>');
        await removeAddon(ctx, rest.join(' '));
      } else if (sub === undefined && isInteractive && !ctx.flags.list && !ctx.flags.json) {
        await manageAddons(ctx);
      } else if (sub === undefined || sub === 'list' || sub === 'ls') {
        printAddons(ctx);
      } else {
        throw new CliError(`Subcomando desconhecido: addons ${sub}`);
      }
      return;
    }
    default:
      throw new CliError(`Comando desconhecido: ${command}. Veja: kino --help`);
  }
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli();
  } catch (err) {
    console.error(errorLine((err as Error).message));
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help || positionals[0] === 'help' || positionals[0] === 'ajuda') {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }

  const ctx = await createContext({ json: values.json ?? false, list: values.list ?? false, verbose: values.verbose ?? false });
  let code = 0;
  try {
    const [command, ...args] = positionals;
    await run(ctx, command?.toLowerCase(), args, values);
    // Ao sair dos menus, devolve o terminal limpo.
    if (usedScreens()) {
      clearScreen();
      flushNotices();
    }
  } catch (err) {
    const error = err as Error;
    if (usedScreens()) clearScreen();
    if (error.name !== 'QuitSignal') {
      console.error(errorLine(error.message));
      if (!(error instanceof CliError)) console.error(pc.dim(`Detalhes em ${ctx.logFile}`));
      code = 1;
    }
  } finally {
    releaseKeyboard();
    if (process.stdout.isTTY) process.stdout.write('\x1b[?25h');
    await disposeContext(ctx);
  }
  return code;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(errorLine((err as Error).message));
    process.exit(1);
  },
);
