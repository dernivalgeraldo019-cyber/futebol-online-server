import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { newId, newRoomCode, newToken, sanitizeName } from '../utils/id.js';

const MAX_PAYLOAD = 8 * 1024;
const ROOM_CAPACITY = 4;
const RECONNECT_GRACE_MS = 60_000;
const POSITION_LIMIT = 25;
const MAX_SPEED = 12;
const NETWORK_TOLERANCE = 1.5;
const MAX_POSE_GAP_SECONDS = 2;

interface ArenaPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  slot: number;
  skin: string;
  moving: boolean;
  stance: string;
  seq: number;
}

interface ArenaPlayer extends ArenaPose {
  id: string;
  name: string;
  connection: ArenaConnection | null;
  hasPose: boolean;
  lastPoseAt: number;
  slot: number;
  reconnectTimer: NodeJS.Timeout | null;
}

interface ArenaRoom {
  id: string;
  players: Map<string, ArenaPlayer>;
}

interface ArenaSession {
  token: string;
  playerId: string;
  name: string;
  roomId: string | null;
  connection: ArenaConnection | null;
  expiresAt: number;
  expiryTimer: NodeJS.Timeout | null;
}

interface ArenaServerOptions {
  allowedOrigins?: readonly string[];
  maxRooms?: number;
  maxMessagesPerSecond?: number;
  reconnectGraceMs?: number;
}

class ArenaConnection {
  playerId = '';
  token = '';
  name = 'Jogador';
  roomId: string | null = null;
  active = true;
  private tokens: number;
  private lastRefill = Date.now();

  constructor(
    readonly ws: WebSocket,
    readonly ip: string,
    private readonly ratePerSecond: number,
  ) {
    this.tokens = ratePerSecond;
  }

  send(payload: unknown): void {
    if (this.active && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        logger.warn(`Falha ao enviar WS Arena (${this.ip}): ${String(error)}`);
      }
    }
  }

  error(code: string, message: string): void {
    this.send({ type: 'error', code, message });
  }

  takeToken(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.ratePerSecond, this.tokens + ((now - this.lastRefill) / 1000) * this.ratePerSecond);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Transporte e estado independentes do protocolo de futebol em /ws. */
export class ArenaWsServer {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  private readonly connections = new Set<ArenaConnection>();
  private readonly sessions = new Map<string, ArenaSession>();
  private readonly rooms = new Map<string, ArenaRoom>();
  private readonly allowedOrigins: Set<string>;
  private readonly maxRooms: number;
  private readonly ratePerSecond: number;
  private readonly reconnectGraceMs: number;
  private readonly upgradeListener: (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void;

  constructor(private readonly server: HttpServer, options: ArenaServerOptions = {}) {
    this.allowedOrigins = new Set((options.allowedOrigins ?? config.arenaAllowedOrigins).map((origin) => origin.trim()).filter(Boolean));
    this.maxRooms = options.maxRooms ?? config.maxRooms;
    this.ratePerSecond = options.maxMessagesPerSecond ?? config.maxMessagesPerSecond;
    this.reconnectGraceMs = options.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    this.upgradeListener = (req, socket, head) => this.onUpgrade(req, socket, head);
    server.on('upgrade', this.upgradeListener);
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req.socket.remoteAddress ?? 'desconhecido'));
    this.wss.on('error', (error) => logger.warn(`WS Arena erro: ${String(error)}`));
  }

  private onUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    } catch {
      return;
    }
    if (pathname !== '/ws/arena') return;

    const origin = req.headers.origin;
    // Navegadores enviam Origin; sua ausência é permitida para clientes nativos.
    if (origin && !this.allowedOrigins.has(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
  }

  private onConnection(ws: WebSocket, ip: string): void {
    const conn = new ArenaConnection(ws, ip, this.ratePerSecond);
    this.connections.add(conn);
    ws.on('message', (data, isBinary) => {
      if (!conn.takeToken()) {
        conn.error('rate_limited', 'Muitas mensagens por segundo.');
        return;
      }
      if (isBinary) {
        conn.error('invalid_message', 'Envie mensagens JSON em texto.');
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString());
      } catch {
        conn.error('invalid_message', 'Mensagem JSON inválida.');
        return;
      }
      if (!isRecord(message) || typeof message.type !== 'string') {
        conn.error('invalid_message', 'Mensagem inválida.');
        return;
      }
      try {
        this.handle(conn, message);
      } catch (error) {
        logger.error('Erro ao processar mensagem WS Arena', error);
        conn.error('internal_error', 'Erro interno no servidor.');
      }
    });
    ws.on('close', () => this.onClose(conn));
    ws.on('error', (error) => logger.warn(`WS Arena erro (${ip}): ${String(error)}`));
  }

  private handle(conn: ArenaConnection, msg: Record<string, unknown>): void {
    if (msg.type === 'hello') {
      this.handleHello(conn, msg);
      return;
    }
    if (!this.isCurrentSession(conn)) {
      conn.error('not_authenticated', 'Envie "hello" antes de qualquer outra mensagem.');
      return;
    }
    if (msg.type === 'findMatch') {
      this.findMatch(conn);
    } else if (msg.type === 'pose') {
      this.handlePose(conn, msg);
    } else if (msg.type === 'leaveRoom') {
      this.leaveRoom(conn);
    } else {
      conn.error('invalid_message', 'Tipo de mensagem desconhecido.');
    }
  }

  private handleHello(conn: ArenaConnection, msg: Record<string, unknown>): void {
    if (conn.playerId) {
      conn.error('already_authenticated', 'Esta conexão já foi autenticada.');
      return;
    }
    if (typeof msg.name !== 'string' || msg.name.length > 128) {
      conn.error('invalid_message', 'Informe um nome válido.');
      return;
    }
    if (msg.token !== undefined && (typeof msg.token !== 'string' || msg.token.length > 128)) {
      conn.error('invalid_message', 'Token inválido.');
      return;
    }

    const name = sanitizeName(msg.name);
    const suppliedToken = typeof msg.token === 'string' ? msg.token : '';
    let session = suppliedToken ? this.sessions.get(suppliedToken) : undefined;
    if (session && session.expiresAt > 0 && session.expiresAt <= Date.now()) {
      this.expireSession(session);
      session = undefined;
    }

    if (session) {
      if (session.expiryTimer) clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
      session.expiresAt = 0;
      if (session.connection && session.connection !== conn) {
        session.connection.active = false;
        session.connection.ws.close(4001, 'Sessão reconectada');
      }
      conn.playerId = session.playerId;
      conn.token = session.token;
      conn.name = name;
      conn.roomId = session.roomId;
      session.name = name;
      session.connection = conn;
      const player = this.playerFor(session);
      if (player) {
        if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
        player.reconnectTimer = null;
        player.connection = conn;
        player.name = name;
      }
      this.sendWelcome(conn);
      if (player && session.roomId) this.sendMatchStart(conn, this.rooms.get(session.roomId)!, player);
      return;
    }

    const token = newToken();
    session = {
      token,
      playerId: newId('p'),
      name,
      roomId: null,
      connection: conn,
      expiresAt: 0,
      expiryTimer: null,
    };
    this.sessions.set(token, session);
    conn.playerId = session.playerId;
    conn.token = token;
    conn.name = name;
    session.connection = conn;
    this.sendWelcome(conn);
  }

  private sendWelcome(conn: ArenaConnection): void {
    conn.send({ type: 'welcome', playerId: conn.playerId, token: conn.token, inRoom: Boolean(conn.roomId) });
  }

  private findMatch(conn: ArenaConnection): void {
    if (conn.roomId) return void conn.error('already_in_room', 'Você já está em uma sala.');
    let room = [...this.rooms.values()].find((candidate) => candidate.players.size < ROOM_CAPACITY);
    if (!room) {
      if (this.rooms.size >= this.maxRooms) return void conn.error('server_full', 'Limite de salas atingido.');
      let id = newRoomCode();
      while (this.rooms.has(id)) id = newRoomCode();
      room = { id, players: new Map() };
      this.rooms.set(id, room);
    }

    const usedSlots = new Set([...room.players.values()].map((player) => player.slot));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;
    const player: ArenaPlayer = {
      id: conn.playerId,
      name: conn.name,
      x: -6 + slot * 4,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      slot,
      skin: 'default',
      moving: false,
      stance: 'standing',
      seq: 0,
      connection: conn,
      hasPose: false,
      lastPoseAt: Date.now(),
      reconnectTimer: null,
    };
    room.players.set(player.id, player);
    conn.roomId = room.id;
    const session = this.sessions.get(conn.token);
    if (session) session.roomId = room.id;

    this.sendMatchStart(conn, room, player);
    this.broadcast(room, { type: 'playerJoined', player: this.publicPlayer(player) }, player.id);
  }

  private sendMatchStart(conn: ArenaConnection, room: ArenaRoom, self: ArenaPlayer): void {
    conn.send({
      type: 'matchStart',
      roomId: room.id,
      self: { id: self.id, name: self.name },
      players: [...room.players.values()].filter((peer) => peer.id !== self.id).map((peer) => this.publicPlayer(peer)),
    });
  }

  private handlePose(conn: ArenaConnection, msg: Record<string, unknown>): void {
    const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
    const player = room?.players.get(conn.playerId);
    if (!room || !player || player.connection !== conn) {
      conn.error('not_in_room', 'Entre em uma sala antes de enviar pose.');
      return;
    }
    if (!isValidPose(msg) || msg.x < -POSITION_LIMIT || msg.x > POSITION_LIMIT || msg.z < -POSITION_LIMIT || msg.z > POSITION_LIMIT || msg.y < 0 || msg.y > 3.2) {
      conn.error('pose_invalid', 'Pose inválida ou fora dos limites.');
      return;
    }
    if (msg.seq <= player.seq) {
      conn.error('sequence_stale', 'A sequência da pose deve ser crescente.');
      return;
    }
    const now = Date.now();
    if (player.hasPose) {
      const elapsed = Math.min(MAX_POSE_GAP_SECONDS, Math.max(0, (now - player.lastPoseAt) / 1000));
      const distance = Math.hypot(msg.x - player.x, msg.z - player.z);
      if (distance > MAX_SPEED * elapsed + NETWORK_TOLERANCE) {
        conn.error('pose_invalid', 'Movimento excede a velocidade permitida.');
        return;
      }
    }

    player.x = msg.x;
    player.y = msg.y;
    player.z = msg.z;
    player.yaw = msg.yaw;
    player.pitch = msg.pitch;
    player.slot = msg.slot;
    player.skin = msg.skin;
    player.moving = msg.moving;
    player.stance = msg.stance;
    player.seq = msg.seq;
    player.hasPose = true;
    player.lastPoseAt = now;
    this.broadcast(room, { type: 'pose', player: this.publicPlayer(player) }, player.id);
  }

  private leaveRoom(conn: ArenaConnection): void {
    if (!conn.roomId) return;
    const room = this.rooms.get(conn.roomId);
    const player = room?.players.get(conn.playerId);
    if (room && player) this.removePlayer(room, player);
    const session = this.sessions.get(conn.token);
    if (session) session.roomId = null;
    conn.roomId = null;
    conn.send({ type: 'left' });
  }

  private removePlayer(room: ArenaRoom, player: ArenaPlayer): void {
    if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
    room.players.delete(player.id);
    this.broadcast(room, { type: 'playerLeft', playerId: player.id });
    const session = [...this.sessions.values()].find((candidate) => candidate.playerId === player.id);
    if (session) session.roomId = null;
    if (room.players.size === 0) this.rooms.delete(room.id);
  }

  private onClose(conn: ArenaConnection): void {
    this.connections.delete(conn);
    const session = this.sessions.get(conn.token);
    if (!session || session.connection !== conn) return;
    session.connection = null;
    session.expiresAt = Date.now() + this.reconnectGraceMs;
    session.expiryTimer = setTimeout(() => this.expireSession(session), this.reconnectGraceMs);
    session.expiryTimer.unref?.();

    const player = this.playerFor(session);
    if (player && player.connection === conn) {
      player.connection = null;
      player.reconnectTimer = session.expiryTimer;
    }
  }

  private expireSession(session: ArenaSession): void {
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
    const room = session.roomId ? this.rooms.get(session.roomId) : undefined;
    const player = room?.players.get(session.playerId);
    if (room && player && !player.connection) this.removePlayer(room, player);
    this.sessions.delete(session.token);
  }

  private playerFor(session: ArenaSession): ArenaPlayer | undefined {
    const room = session.roomId ? this.rooms.get(session.roomId) : undefined;
    return room?.players.get(session.playerId);
  }

  private isCurrentSession(conn: ArenaConnection): boolean {
    if (!conn.active || !conn.playerId) return false;
    const session = this.sessions.get(conn.token);
    return Boolean(session && session.connection === conn);
  }

  private publicPlayer(player: ArenaPlayer): Record<string, unknown> {
    return {
      id: player.id,
      name: player.name,
      x: player.x,
      y: player.y,
      z: player.z,
      yaw: player.yaw,
      pitch: player.pitch,
      slot: player.slot,
      skin: player.skin,
      moving: player.moving,
      stance: player.stance,
      seq: player.seq,
    };
  }

  private broadcast(room: ArenaRoom, payload: unknown, exceptPlayerId?: string): void {
    for (const player of room.players.values()) {
      if (player.id !== exceptPlayerId) player.connection?.send(payload);
    }
  }

  close(): void {
    this.server.removeListener('upgrade', this.upgradeListener);
    for (const session of this.sessions.values()) {
      if (session.expiryTimer) clearTimeout(session.expiryTimer);
    }
    for (const room of this.rooms.values()) {
      for (const player of room.players.values()) {
        if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
      }
    }
    this.wss.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidPose(msg: Record<string, unknown>): msg is Record<string, unknown> & ArenaPose {
  return isFiniteNumber(msg.seq) && Number.isSafeInteger(msg.seq) && msg.seq > 0 &&
    isFiniteNumber(msg.x) && isFiniteNumber(msg.y) && isFiniteNumber(msg.z) &&
    isFiniteNumber(msg.yaw) && Math.abs(msg.yaw) <= 36_000 &&
    isFiniteNumber(msg.pitch) && msg.pitch >= -90 && msg.pitch <= 90 &&
    Number.isInteger(msg.slot) && (msg.slot as number) >= 0 && (msg.slot as number) < ROOM_CAPACITY &&
    typeof msg.skin === 'string' && msg.skin.length > 0 && msg.skin.length <= 32 &&
    typeof msg.moving === 'boolean' &&
    typeof msg.stance === 'string' && msg.stance.length > 0 && msg.stance.length <= 24;
}
