import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { WebSocket } from 'ws';
import { ArenaWsServer } from '../src/net/arenaWsServer.js';

class TestClient {
  readonly messages: any[] = [];
  private readonly waiters: Array<{ type: string; resolve: (message: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString());
      const index = this.waiters.findIndex((waiter) => waiter.type === message.type);
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.messages.push(message);
      }
    });
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  next(type: string, timeout = 1500): Promise<any> {
    const index = this.messages.findIndex((message) => message.type === type);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`Timeout aguardando ${type}; recebidas: ${JSON.stringify(this.messages)}`));
      }, timeout);
      this.waiters.push({ type, resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
      setTimeout(() => {
        if (this.ws.readyState !== WebSocket.CLOSED) this.ws.terminate();
        resolve();
      }, 300);
    });
  }
}

let server: Server | undefined;
let arena: ArenaWsServer | undefined;
let clients: TestClient[] = [];
let address = '';

async function start(options: ConstructorParameters<typeof ArenaWsServer>[1] = {}): Promise<void> {
  server = createServer();
  arena = new ArenaWsServer(server, { allowedOrigins: ['http://127.0.0.1:8765'], ...options });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  address = `ws://127.0.0.1:${port}/ws/arena`;
}

async function connect(name: string, token?: string): Promise<{ client: TestClient; welcome: any }> {
  const ws = new WebSocket(address);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const client = new TestClient(ws);
  clients.push(client);
  client.send({ type: 'hello', name, ...(token ? { token } : {}) });
  return { client, welcome: await client.next('welcome') };
}

async function joinArena(name: string): Promise<{ client: TestClient; welcome: any; match: any }> {
  const { client, welcome } = await connect(name);
  client.send({ type: 'findMatch' });
  return { client, welcome, match: await client.next('matchStart') };
}

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients = [];
  arena?.close();
  arena = undefined;
  if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

describe('/ws/arena', () => {
  it('autentica, coloca dois clientes sem código na mesma sala e retransmite join/pose', async () => {
    await start();
    const first = await joinArena('Um');
    expect(first.welcome.playerId).toBeTruthy();
    expect(first.welcome.token).toBeTruthy();
    expect(first.welcome.inRoom).toBe(false);
    expect(first.match.players).toEqual([]);

    const second = await joinArena('Dois');
    expect(second.match.roomId).toBe(first.match.roomId);
    expect(second.match.players).toHaveLength(1);
    expect(second.match.players[0].name).toBe('Um');
    const joined = await first.client.next('playerJoined');
    expect(joined.player.id).toBe(second.welcome.playerId);

    second.client.send({ type: 'pose', seq: 1, x: 1, y: 2.4, z: 2, yaw: 30, pitch: 5, slot: 1, skin: 'blue', moving: true, stance: 'run' });
    const pose = await first.client.next('pose');
    expect(pose.player).toMatchObject({ id: second.welcome.playerId, x: 1, y: 2.4, z: 2, yaw: 30, pitch: 5, slot: 1, skin: 'blue', moving: true, stance: 'run', seq: 1 });

    second.client.send({ type: 'leaveRoom' });
    expect((await first.client.next('playerLeft')).playerId).toBe(second.welcome.playerId);
  });

  it('reconecta pelo token e envia matchStart com os peers da sala', async () => {
    await start();
    const first = await joinArena('Um');
    const second = await joinArena('Dois');
    const firstToken = first.welcome.token;
    await first.client.close();

    const reconnected = await connect('Um de volta', firstToken);
    expect(reconnected.welcome.playerId).toBe(first.welcome.playerId);
    const match = await reconnected.client.next('matchStart');
    expect(reconnected.welcome.inRoom).toBe(true);
    expect(match.roomId).toBe(first.match.roomId);
    expect(match.self).toEqual({ id: first.welcome.playerId, name: 'Um de volta' });
    expect(match.players.map((player: any) => player.id)).toContain(second.welcome.playerId);
  });

  it('cria nova sala ao exceder quatro participantes', async () => {
    await start();
    const matches = [];
    for (let i = 0; i < 5; i++) matches.push((await joinArena(`P${i}`)).match);
    expect(matches.slice(0, 4).map((match) => match.roomId).every((roomId) => roomId === matches[0].roomId)).toBe(true);
    expect(matches[4].roomId).not.toBe(matches[0].roomId);
    expect(matches[4].players).toEqual([]);
  });

  it('rejeita poses inválidas, fora dos limites, teleporte e sequência obsoleta', async () => {
    await start();
    const { client } = await joinArena('Teste');
    const base = { type: 'pose', seq: 7, x: -6, y: 0, z: 0, yaw: 0, pitch: 0, slot: 0, skin: 'default', moving: false, stance: 'standing' };
    client.send({ ...base, x: 25.01 });
    expect((await client.next('error')).code).toBe('pose_invalid');

    client.send(base);
    await new Promise((resolve) => setTimeout(resolve, 30));
    client.send(base);
    expect((await client.next('error')).code).toBe('sequence_stale');

    client.send({ ...base, seq: 8, x: 20 });
    expect((await client.next('error')).code).toBe('pose_invalid');
    client.send({ ...base, seq: 8, y: 3.21 });
    expect((await client.next('error')).code).toBe('pose_invalid');
    client.send({ ...base, seq: 8, yaw: Number.NaN });
    expect((await client.next('error')).code).toBe('pose_invalid');
  });

  it('aplica limite de mensagens por conexão', async () => {
    await start({ maxMessagesPerSecond: 2 });
    const { client } = await connect('Flood');
    client.send({ type: 'findMatch' });
    await client.next('matchStart');
    client.send({ type: 'findMatch' });
    expect((await client.next('error')).code).toBe('rate_limited');
  });
});
