import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { AccountStore, type Character } from './accounts/accountStore.js';
import { logger, setLogLevel } from './logger.js';
import { ArenaWsServer } from './net/arenaWsServer.js';
import { GameServer } from './net/wsServer.js';

setLogLevel(config.logLevel);

const publicDir = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const startedAt = Date.now();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'access-control-allow-origin': config.corsOrigin,
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 64 * 1024) return null;
    chunks.push(data);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function bearer(req: IncomingMessage): string {
  const value = req.headers.authorization ?? '';
  return value.startsWith('Bearer ') ? value.slice(7) : '';
}

function healthBody(game: GameServer): Record<string, unknown> {
  return {
    status: 'ok',
    uptime: Math.round((Date.now() - startedAt) / 1000),
    version: process.env.npm_package_version ?? '0.1.0',
    ...game.stats,
  };
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const filePath = join(publicDir, normalize(relative));

  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403).end('Forbidden');
    return true;
  }

  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'public, max-age=60',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': config.corsOrigin,
      'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
      'access-control-allow-headers': 'content-type,authorization',
    });
    res.end();
    return;
  }

  if (url.pathname === '/health') return sendJson(res, 200, healthBody(game));
  if (url.pathname === '/api/rooms') return sendJson(res, 200, { rooms: game.rooms.list() });

  if (url.pathname === '/api/accounts' && req.method === 'POST') {
    const body = await readJson(req);
    const name = typeof body?.name === 'string' ? body.name : '';
    const character = body?.character;
    if (!['B', 'J', 'N', 'D'].includes(String(character))) {
      return sendJson(res, 400, { error: 'character_invalid', message: 'Escolha um personagem válido.' });
    }
    try {
      const created = await accounts.create({ name, character: character as Character });
      return sendJson(res, 201, created);
    } catch (error) {
      logger.error('Falha ao salvar conta', error);
      return sendJson(res, 503, { error: 'account_storage_unavailable', message: 'Não foi possível salvar a conta agora. Tente novamente.' });
    }
  }

  if (url.pathname === '/api/accounts/restore' && req.method === 'POST') {
    const body = await readJson(req);
    const id = typeof body?.id === 'string' ? body.id : '';
    const recoveryCode = typeof body?.recoveryCode === 'string' ? body.recoveryCode : '';
    try {
      const restored = await accounts.restore(id, recoveryCode);
      return restored ? sendJson(res, 200, restored) : sendJson(res, 401, { error: 'recovery_invalid', message: 'Código de recuperação inválido.' });
    } catch (error) {
      logger.error('Falha ao restaurar conta', error);
      return sendJson(res, 503, { error: 'account_storage_unavailable', message: 'Não foi possível acessar as contas agora. Tente novamente.' });
    }
  }

  const accountMatch = url.pathname.match(/^\/api\/accounts\/([a-f0-9]+)$/);
  if (accountMatch && req.method === 'PATCH') {
    const body = await readJson(req);
    const progress = body?.progress && typeof body.progress === 'object' ? body.progress as Record<string, unknown> : undefined;
    try {
      const updated = await accounts.update(accountMatch[1], bearer(req), {
        name: typeof body?.name === 'string' ? body.name : undefined,
        progress: progress as never,
      });
      return updated ? sendJson(res, 200, { account: updated }) : sendJson(res, 401, { error: 'auth_invalid', message: 'Token da conta inválido.' });
    } catch (error) {
      logger.error('Falha ao salvar progresso', error);
      return sendJson(res, 503, { error: 'account_storage_unavailable', message: 'Não foi possível salvar o progresso agora. Tente novamente.' });
    }
  }

  if (url.pathname === '/metrics') {
    const body = [
      '# HELP futebol_rooms_total Salas ativas',
      '# TYPE futebol_rooms_total gauge',
      `futebol_rooms_total ${game.stats.rooms}`,
      '# HELP futebol_players_connected Jogadores conectados',
      '# TYPE futebol_players_connected gauge',
      `futebol_players_connected ${game.stats.players}`,
      '# HELP futebol_uptime_seconds Tempo de atividade',
      '# TYPE futebol_uptime_seconds counter',
      `futebol_uptime_seconds ${Math.round((Date.now() - startedAt) / 1000)}`,
      '# HELP futebol_ticks_total Ticks de simulação',
      '# TYPE futebol_ticks_total counter',
      `futebol_ticks_total ${game.rooms.tickCount}`,
      '',
    ].join('\n');
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(body);
    return;
  }

  if (await serveStatic(url.pathname, res)) return;

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const game = new GameServer(server);
const arena = new ArenaWsServer(server);
const accounts = new AccountStore(config.accountFile);

await accounts.load();

server.listen(config.port, config.host, () => {
  logger.info(`Servidor de futebol online ouvindo em http://${config.host}:${config.port}`);
  logger.info(`WebSocket: ws://${config.host}:${config.port}/ws`);
  logger.info(`Playground: http://localhost:${config.port}/`);
});

function shutdown(signal: string): void {
  logger.info(`Recebido ${signal}, encerrando...`);
  game.close();
  arena.close();
  server.close(() => {
    logger.info('Servidor encerrado.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (error) => {
  logger.error('Exceção não tratada', error);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Promise rejeitada sem tratamento', reason);
});
