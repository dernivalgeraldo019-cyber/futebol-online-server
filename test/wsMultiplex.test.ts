import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { WebSocket } from 'ws';
import { ArenaWsServer } from '../src/net/arenaWsServer.js';
import { GameServer } from '../src/net/wsServer.js';

let server: Server | undefined;
let football: GameServer | undefined;
let arena: ArenaWsServer | undefined;
let clients: WebSocket[] = [];

function nextMessage(ws: WebSocket, type: string, timeoutMs = 1500): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timeout aguardando ${type}`));
    }, timeoutMs);
    const onMessage = (data: Buffer) => {
      let message: any;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(message);
    };
    ws.on('message', onMessage);
  });
}

async function openClient(path: string): Promise<WebSocket> {
  const port = (server!.address() as import('node:net').AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  clients.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

async function closeClient(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
    setTimeout(() => {
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      resolve();
    }, 300);
  });
}

afterEach(async () => {
  await Promise.all(clients.map(closeClient));
  clients = [];
  football?.close();
  football = undefined;
  arena?.close();
  arena = undefined;
  if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe('roteamento WebSocket compartilhado', () => {
  it('mantém o protocolo de futebol em /ws e aceita /ws/arena no mesmo servidor', async () => {
    server = createServer();
    football = new GameServer(server);
    arena = new ArenaWsServer(server, { allowedOrigins: ['http://127.0.0.1:8765'] });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));

    const footballClient = await openClient('/ws');
    const footballWelcome = nextMessage(footballClient, 'welcome');
    footballClient.send(JSON.stringify({ type: 'hello', name: 'Teste futebol' }));
    expect(await footballWelcome).toMatchObject({ type: 'welcome', tickRate: 30, snapshotRate: 15 });

    const arenaClient = await openClient('/ws/arena');
    const arenaWelcome = nextMessage(arenaClient, 'welcome');
    arenaClient.send(JSON.stringify({ type: 'hello', name: 'Teste Arena' }));
    const welcome = await arenaWelcome;
    expect(welcome).toMatchObject({ type: 'welcome', inRoom: false });

    const matchStart = nextMessage(arenaClient, 'matchStart');
    arenaClient.send(JSON.stringify({ type: 'findMatch' }));
    expect(await matchStart).toMatchObject({ type: 'matchStart', self: { name: 'Teste Arena' }, players: [] });
  });
});
