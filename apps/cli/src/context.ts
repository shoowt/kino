import fs from 'node:fs';
import path from 'node:path';
import { KinoEngine, setLogSink } from '@kino/engine';

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

export interface GlobalFlags {
  json: boolean;
  list: boolean;
  verbose: boolean;
}

export interface Ctx {
  engine: KinoEngine;
  flags: GlobalFlags;
  logFile: string;
}

/**
 * Inicia o engine no mesmo processo. Os logs vão para `kino.log` na pasta de dados
 * (ou também para o stderr com `--verbose`) para não atrapalhar menus e o painel do player.
 */
export async function createContext(flags: GlobalFlags): Promise<Ctx> {
  const engine = new KinoEngine();
  fs.mkdirSync(engine.config.dataDir, { recursive: true });
  const logFile = path.join(engine.config.dataDir, 'kino.log');
  const stream = fs.createWriteStream(logFile, { flags: 'a' });
  setLogSink((_level, line) => {
    stream.write(`${line}\n`);
    if (flags.verbose) process.stderr.write(`${line}\n`);
  });
  await engine.start();
  return { engine, flags, logFile };
}

export async function disposeContext(ctx: Ctx): Promise<void> {
  await ctx.engine.stop();
}
