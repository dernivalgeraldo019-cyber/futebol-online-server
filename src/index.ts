import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { logger, setLogLevel } from './logger.js';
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
      'access-control-allow-methods': 'GET,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    res.end();
    return;
  }

  if (url.pathname === '/health') return sendJson(res, 200, healthBody(game));
  if (url.pathname === '/api/rooms') return sendJson(res, 200, { rooms: game.rooms.list() });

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

server.listen(config.port, config.host, () => {
  logger.info(`Servidor de futebol online ouvindo em http://${config.host}:${config.port}`);
  logger.info(`WebSocket: ws://${config.host}:${config.port}/ws`);
  logger.info(`Playground: http://localhost:${config.port}/`);
});

function shutdown(signal: string): void {
  logger.info(`Recebido ${signal}, encerrando...`);
  game.close();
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
