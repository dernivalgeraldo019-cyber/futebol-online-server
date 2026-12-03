import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../config.js';
import { SNAPSHOT_HZ, TICK_HZ } from '../game/constants.js';
import { logger } from '../logger.js';
import { RoomManager } from '../rooms/roomManager.js';
import type { Client, Room } from '../rooms/room.js';
import { newId, newToken, sanitizeName } from '../utils/id.js';
import { parseClientMessage, type ClientMessage } from './protocol.js';

interface Session {
  playerId: string;
  name: string;
  roomId: string | null;
}

class Connection implements Client {
  playerId = '';
  name = 'Jogador';
  token = '';
  roomId: string | null = null;

  private tokens: number;
  private lastRefill = Date.now();

  constructor(
    readonly ws: WebSocket,
    readonly ip: string,
    private readonly ratePerSecond: number,
  ) {
    this.tokens = ratePerSecond;
  }

  get id(): string {
    return this.playerId;
  }

  send(payload: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  error(code: string, message: string): void {
    this.send({ type: 'error', code, message });
  }

  /** Token bucket simples para limitar flood de mensagens. */
  takeToken(): boolean {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.lastRefill = now;
    this.tokens = Math.min(this.ratePerSecond, this.tokens + elapsed * this.ratePerSecond);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export class GameServer {
  readonly rooms: RoomManager;
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<WebSocket, Connection>();
  private readonly sessions = new Map<string, Session>();
  private readonly heartbeat: NodeJS.Timeout;
  private readonly upgradeListener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

  constructor(private readonly server: HttpServer) {
    this.rooms = new RoomManager(
      {
        name: 'Futebol Online',
        maxPlayers: config.maxPlayersPerRoom,
        matchDuration: config.matchDuration,
        scoreLimit: config.scoreLimit,
      },
      config.maxRooms,
      config.reconnectGraceSeconds * 1000,
    );

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 8 * 1024,
      perMessageDeflate: false,
    });

    this.upgradeListener = (req, socket, head) => {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
      } catch {
        return;
      }
      if (pathname !== '/ws') return;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    };
    this.server.on('upgrade', this.upgradeListener);

    this.wss.on('connection', (ws, req) => this.onConnection(ws, req.socket.remoteAddress ?? 'desconhecido'));

    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        ws.ping();
      }
    }, 30_000);
    this.heartbeat.unref?.();

    this.rooms.start();
  }

  private onConnection(ws: WebSocket, ip: string): void {
    const conn = new Connection(ws, ip, config.maxMessagesPerSecond);
    this.connections.set(ws, conn);

    ws.on('message', (data) => {
      if (!conn.takeToken()) {
        conn.error('rate_limited', 'Muitas mensagens por segundo.');
        return;
      }
      const raw = typeof data === 'string' ? data : data.toString();
      const message = parseClientMessage(raw);
      if (!message) {
        conn.error('invalid_message', 'Mensagem inválida.');
        return;
      }
      try {
        this.handle(conn, message);
      } catch (error) {
        logger.error('Erro ao processar mensagem', error);
        conn.error('internal_error', 'Erro interno no servidor.');
      }
    });

    ws.on('close', () => this.onClose(ws, conn));
    ws.on('error', (error) => logger.warn(`WS erro (${ip}): ${String(error)}`));
  }

  private onClose(ws: WebSocket, conn: Connection): void {
    this.connections.delete(ws);

    if (conn.roomId) {
      const room = this.rooms.get(conn.roomId);
      const player = room?.players.get(conn.playerId);
      // Só marca como caído se a vaga ainda pertence a esta conexão
      // (evita derrubar o jogador novo quando o socket antigo fecha).
      if (room && player && player.client === conn) {
        room.markDisconnected(conn.playerId);
      }
    }

    logger.debug(`Conexão fechada: ${conn.name} (${conn.ip})`);
  }

  // ------------------------------------------------------------------ rotas

  private handle(conn: Connection, msg: ClientMessage): void {
    switch (msg.type) {
      case 'hello':
        this.handleHello(conn, msg);
        return;
      case 'ping':
        conn.send({ type: 'pong', t: msg.t, serverTime: Date.now() });
        return;
      default:
        break;
    }

    if (!conn.playerId) {
      conn.error('not_authenticated', 'Envie "hello" antes de qualquer outra mensagem.');
      return;
    }

    switch (msg.type) {
      case 'createRoom': {
        if (conn.roomId) return void conn.error('already_in_room', 'Você já está em uma sala.');
        const room = this.rooms.create({
          name: msg.name,
          maxPlayers: msg.maxPlayers,
          matchDuration: msg.matchDuration,
          scoreLimit: msg.scoreLimit,
        });
        if (!room) return void conn.error('server_full', 'Limite de salas atingido.');
        this.joinRoom(conn, room);
        return;
      }
      case 'findMatch': {
        if (conn.roomId) return void conn.error('already_in_room', 'Você já está buscando ou jogando uma partida.');
        const room = this.rooms.findMatch();
        if (!room) return void conn.error('server_full', 'A fila de partidas está cheia. Tente novamente.');
        this.joinRoom(conn, room);
        return;
      }
      case 'joinRoom': {
        if (conn.roomId) return void conn.error('already_in_room', 'Você já está em uma sala.');
        const room = this.rooms.get(msg.roomId);
        if (!room) return void conn.error('room_not_found', 'Sala não encontrada.');
        this.joinRoom(conn, room);
        return;
      }
      case 'leaveRoom': {
        this.leaveRoom(conn);
        return;
      }
      case 'setTeam': {
        const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
        if (room) room.setTeam(conn.playerId, msg.team);
        return;
      }
      case 'ready': {
        const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
        if (room) room.setReady(conn.playerId, msg.ready);
        return;
      }
      case 'input': {
        const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
        if (room) {
          room.setInput(conn.playerId, {
            seq: msg.seq,
            move: msg.move,
            sprint: msg.sprint,
            protect: msg.protect,
            kick: msg.kick,
            action: msg.action,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private handleHello(conn: Connection, msg: { name?: string; token?: string }): void {
    const name = sanitizeName(msg.name, conn.name);

    if (msg.token) {
      const session = this.sessions.get(msg.token);
      if (session) {
        conn.playerId = session.playerId;
        conn.token = msg.token;
        conn.name = name;
        session.name = name;

        const room = session.roomId ? this.rooms.get(session.roomId) : undefined;
        if (room && room.hasPlayer(conn.playerId)) {
          const result = room.reconnect(conn.playerId, conn);
          if (result.ok) {
            conn.roomId = room.id;
            this.sendWelcome(conn);
            room.broadcastRoomState();
            return;
          }
        }

        session.roomId = null;
        this.sendWelcome(conn);
        return;
      }
    }

    conn.playerId = newId('p');
    conn.token = newToken();
    conn.name = name;
    this.sessions.set(conn.token, { playerId: conn.playerId, name, roomId: null });
    this.sendWelcome(conn);
  }

  private sendWelcome(conn: Connection): void {
    conn.send({
      type: 'welcome',
      playerId: conn.playerId,
      token: conn.token,
      serverTime: Date.now(),
      tickRate: TICK_HZ,
      snapshotRate: SNAPSHOT_HZ,
    });
  }

  private joinRoom(conn: Connection, room: Room): void {
    const result = room.join(conn);
    if (!result.ok) {
      conn.error('join_failed', result.error ?? 'Não foi possível entrar na sala.');
      return;
    }

    conn.roomId = room.id;
    const session = this.sessions.get(conn.token);
    if (session) session.roomId = room.id;

    conn.send({
      type: 'joined',
      roomId: room.id,
      name: room.options.name,
      you: { id: conn.playerId, name: conn.name, character: room.players.get(conn.playerId)?.character ?? 'B', team: room.players.get(conn.playerId)?.team ?? 'home' },
    });
    room.broadcastRoomState();
  }

  private leaveRoom(conn: Connection): void {
    if (!conn.roomId) return;
    const room = this.rooms.get(conn.roomId);
    if (room) room.leave(conn.playerId);

    const session = this.sessions.get(conn.token);
    if (session) session.roomId = null;

    conn.roomId = null;
    conn.send({ type: 'left' });
  }

  close(): void {
    clearInterval(this.heartbeat);
    this.rooms.stop();
    this.server.removeListener('upgrade', this.upgradeListener);
    this.wss.close();
  }

  get stats(): { rooms: number; players: number; sessions: number; connections: number } {
    return {
      rooms: this.rooms.rooms.size,
      players: this.rooms.playerCount,
      sessions: this.sessions.size,
      connections: this.connections.size,
    };
  }
}
