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

  it('retransmite disparo, muzzle flash e impactos apenas depois de validar os dados', async () => {
    await start();
    const first = await joinArena('Observador');
    const second = await joinArena('Atirador');
    await first.client.next('playerJoined');
    second.client.send({ type: 'pose', seq: 1, x: -2, y: 0, z: 0, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    await first.client.next('pose');
    const shot = {
      type: 'shot', seq: 1, slot: 1,
      muzzle: { x: -2, y: 1.35, z: 0 },
      ends: [{ x: 18, y: 1.2, z: 0 }],
      impacts: [{ x: 6, y: 1.2, z: 0 }],
    };
    second.client.send(shot);
    expect(await first.client.next('shot')).toMatchObject({
      type: 'shot', playerId: second.welcome.playerId, name: 'Atirador', seq: 1, slot: 1,
      muzzle: shot.muzzle, ends: shot.ends, impacts: shot.impacts,
    });

    second.client.send(shot);
    expect((await second.client.next('error')).code).toBe('sequence_stale');
    await new Promise((resolve) => setTimeout(resolve, 260));
    second.client.send({ ...shot, seq: 2, ends: [{ x: 70, y: 1, z: 0 }] });
    expect((await second.client.next('error')).code).toBe('shot_invalid');
  });

  it('calcula dano pela trajetória, ignora tiros que erram e respeita arma equipada', async () => {
    await start();
    const shooter = await joinArena('Atirador');
    const target = await joinArena('Alvo');
    await shooter.client.next('playerJoined');
    shooter.client.send({ type: 'pose', seq: 1, x: -6, y: 0, z: 3, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    target.client.send({ type: 'pose', seq: 1, x: -2, y: 0, z: 3, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    await target.client.next('pose');
    await shooter.client.next('pose');

    const shot = { type: 'shot', seq: 1, slot: 1, muzzle: { x: -5.7, y: 1.2, z: 3 }, ends: [{ x: 4, y: 1.2, z: 3 }], impacts: [] };
    shooter.client.send(shot);
    const damage = await target.client.next('playerDamaged');
    expect(damage).toMatchObject({ attackerId: shooter.welcome.playerId, victimId: target.welcome.playerId, damage: 18, health: 82, head: false, eliminated: false });
    expect(await shooter.client.next('playerDamaged')).toMatchObject({ victimId: target.welcome.playerId, health: 82 });

    await new Promise((resolve) => setTimeout(resolve, 260));
    shooter.client.send({ ...shot, seq: 2, ends: [{ x: 4, y: 1.2, z: 5 }] });
    await target.client.next('shot');
    await expect(target.client.next('playerDamaged', 120)).rejects.toThrow();

    shooter.client.send({ ...shot, seq: 3, slot: 0 });
    expect((await shooter.client.next('error')).code).toBe('shot_invalid');
  });

  it('bloqueia dano através de caixas sólidas da arena', async () => {
    await start();
    const shooter = await joinArena('Atirador');
    const target = await joinArena('Alvo');
    await shooter.client.next('playerJoined');
    shooter.client.send({ type: 'pose', seq: 1, x: -6, y: 0, z: 2, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    target.client.send({ type: 'pose', seq: 1, x: 10, y: 0, z: 2, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    await target.client.next('pose');
    await shooter.client.next('pose');
    shooter.client.send({ type: 'shot', seq: 1, slot: 1, muzzle: { x: -5.7, y: 1.2, z: 2 }, ends: [{ x: 15, y: 1.2, z: 2 }], impacts: [] });
    await target.client.next('shot');
    await expect(target.client.next('playerDamaged', 120)).rejects.toThrow();
  });

  it('não aplica dano a jogadores de outra sala privada', async () => {
    await start();
    const inviter = await connect('Privado A');
    const invitee = await connect('Privado B');
    inviter.client.send({ type: 'invitePlayer', playerId: invitee.welcome.playerId });
    const invitation = await invitee.client.next('trainingInvite');
    invitee.client.send({ type: 'acceptInvite', inviteId: invitation.inviteId });
    const [privateMatchA, privateMatchB] = await Promise.all([inviter.client.next('matchStart'), invitee.client.next('matchStart')]);
    expect(privateMatchA.roomId).toBe(privateMatchB.roomId);

    const shooter = await joinArena('Público');
    expect(shooter.match.roomId).not.toBe(privateMatchA.roomId);
    shooter.client.send({ type: 'pose', seq: 1, x: -6, y: 0, z: 3, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    invitee.client.send({ type: 'pose', seq: 1, x: -2, y: 0, z: 3, yaw: 0, pitch: 0, slot: 1, skin: 'default', moving: false, stance: 'stand' });
    await inviter.client.next('pose');
    shooter.client.send({ type: 'shot', seq: 1, slot: 1, muzzle: { x: -5.7, y: 1.2, z: 3 }, ends: [{ x: 4, y: 1.2, z: 3 }], impacts: [] });
    await expect(invitee.client.next('playerDamaged', 120)).rejects.toThrow();
  });

  it('elimina com headshot de sniper, bloqueia disparo enquanto morto e reaparece com vida cheia', async () => {
    await start();
    const shooter = await joinArena('Atirador');
    const target = await joinArena('Alvo');
    await shooter.client.next('playerJoined');
    shooter.client.send({ type: 'pose', seq: 1, x: -6, y: 0, z: 3, yaw: 0, pitch: 0, slot: 4, skin: 'default', moving: false, stance: 'stand' });
    target.client.send({ type: 'pose', seq: 1, x: -2, y: 0, z: 3, yaw: 0, pitch: 0, slot: 7, skin: 'default', moving: false, stance: 'stand' });
    await target.client.next('pose');
    await shooter.client.next('pose');
    shooter.client.send({ type: 'shot', seq: 1, slot: 4, muzzle: { x: -5.7, y: 1.7, z: 3 }, ends: [{ x: 4, y: 1.7, z: 3 }], impacts: [] });
    expect(await target.client.next('playerDamaged')).toMatchObject({ damage: 100, health: 0, head: true, eliminated: true });
    expect(await shooter.client.next('playerDamaged')).toMatchObject({ victimId: target.welcome.playerId, health: 0, eliminated: true });

    target.client.send({ type: 'shot', seq: 1, slot: 1, muzzle: { x: -1.7, y: 1.2, z: 3 }, ends: [{ x: 5, y: 1.2, z: 3 }], impacts: [] });
    expect((await target.client.next('error')).code).toBe('player_eliminated');
    const respawn = await target.client.next('playerRespawn', 3_500);
    expect(respawn.player).toMatchObject({ id: target.welcome.playerId, health: 100, alive: true, x: -2, y: 0, z: 0, slot: 7 });
  });

  it('lista jogadores conectados e inicia uma sala privada quando o convite é aceito', async () => {
    await start();
    const inviter = await connect('Convidador');
    await inviter.client.next('onlinePlayers');
    const invitee = await connect('Convidado');
    const roster = await inviter.client.next('onlinePlayers');
    expect(roster.players).toContainEqual({
      playerId: invitee.welcome.playerId, name: 'Convidado', inRoom: false, canInvite: true,
    });

    inviter.client.send({ type: 'invitePlayer', playerId: invitee.welcome.playerId });
    const sent = await inviter.client.next('inviteSent');
    expect(sent.playerName).toBe('Convidado');
    const incoming = await invitee.client.next('trainingInvite');
    expect(incoming.fromName).toBe('Convidador');
    invitee.client.send({ type: 'acceptInvite', inviteId: incoming.inviteId });
    const [inviterMatch, inviteeMatch] = await Promise.all([
      inviter.client.next('matchStart'), invitee.client.next('matchStart'),
    ]);
    expect(inviterMatch).toMatchObject({ invited: true, players: [{ id: invitee.welcome.playerId, name: 'Convidado' }] });
    expect(inviteeMatch).toMatchObject({ roomId: inviterMatch.roomId, invited: true, players: [{ id: inviter.welcome.playerId, name: 'Convidador' }] });

    const publicPlayer = await joinArena('Fila pública');
    expect(publicPlayer.match.roomId).not.toBe(inviterMatch.roomId);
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
    expect(match.self).toEqual({ id: first.welcome.playerId, name: 'Um de volta', health: 100, alive: true });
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
