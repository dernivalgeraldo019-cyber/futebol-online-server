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
const MAX_SHOT_DISTANCE = 45;
const SHOT_ORIGIN_TOLERANCE = 5;
const PLAYER_MAX_HEALTH = 100;
const PLAYER_RADIUS = 0.42;
const RESPAWN_DELAY_MS = 2_500;
const POSE_FRESH_MS = 1_500;
const SHOT_COOLDOWN_MS = [520, 240, 0, 750, 1_050, 0, 145, 620];
const SHOT_DAMAGE = [24, 18, 0, 12, 90, 0, 15, 30];
const HEAD_MULTIPLIER = 1.5;
const TRAINING_CRATES = [
  [-5, -4, 2.2, 1.6, 2], [5, -8, 3, 1.3, 2], [-8, -10, 4, 2.4, 2],
  [8, 2, 2.2, 1.6, 2], [-6, 7, 3, 0.8, 2], [5, 9, 3, 1.3, 2],
  [12, -8, 2.7, 2, 2], [-11, 0, 2.2, 1.6, 2], [-1.2, -11, 2, 0.67, 2],
] as const;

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
  seat: number;
  connection: ArenaConnection | null;
  hasPose: boolean;
  lastPoseAt: number;
  slot: number;
  reconnectTimer: NodeJS.Timeout | null;
  lastShotSeq: number;
  lastShotAt: number;
  health: number;
  alive: boolean;
  respawnTimer: NodeJS.Timeout | null;
}

interface ArenaRoom {
  id: string;
  inviteOnly: boolean;
  players: Map<string, ArenaPlayer>;
}

interface ArenaInvite {
  id: string;
  fromPlayerId: string;
  toPlayerId: string;
  expiresTimer: NodeJS.Timeout;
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
  private readonly invites = new Map<string, ArenaInvite>();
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
    } else if (msg.type === 'listPlayers') {
      this.sendOnlinePlayers(conn);
    } else if (msg.type === 'invitePlayer') {
      this.invitePlayer(conn, msg);
    } else if (msg.type === 'acceptInvite') {
      this.acceptInvite(conn, msg);
    } else if (msg.type === 'declineInvite') {
      this.declineInvite(conn, msg);
    } else if (msg.type === 'pose') {
      this.handlePose(conn, msg);
    } else if (msg.type === 'shot') {
      this.handleShot(conn, msg);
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
      this.broadcastOnlinePlayers();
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
    this.broadcastOnlinePlayers();
  }

  private sendWelcome(conn: ArenaConnection): void {
    conn.send({ type: 'welcome', playerId: conn.playerId, token: conn.token, inRoom: Boolean(conn.roomId) });
  }

  private findMatch(conn: ArenaConnection): void {
    if (conn.roomId) return void conn.error('already_in_room', 'Você já está em uma sala.');
    let room = [...this.rooms.values()].find((candidate) => !candidate.inviteOnly && candidate.players.size < ROOM_CAPACITY);
    if (!room) {
      if (this.rooms.size >= this.maxRooms) return void conn.error('server_full', 'Limite de salas atingido.');
      let id = newRoomCode();
      while (this.rooms.has(id)) id = newRoomCode();
      room = { id, inviteOnly: false, players: new Map() };
      this.rooms.set(id, room);
    }

    const usedSlots = new Set([...room.players.values()].map((player) => player.seat));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;
    const player = this.addPlayerToRoom(conn, room, slot);

    this.sendMatchStart(conn, room, player);
    this.broadcast(room, { type: 'playerJoined', player: this.publicPlayer(player) }, player.id);
    this.broadcastOnlinePlayers();
  }

  private addPlayerToRoom(conn: ArenaConnection, room: ArenaRoom, slot: number): ArenaPlayer {
    const player: ArenaPlayer = {
      id: conn.playerId, name: conn.name, seat: slot, x: -6 + slot * 4, y: 0, z: 0,
      yaw: 0, pitch: 0, slot: 2, skin: 'default', moving: false, stance: 'standing', seq: 0,
      connection: conn, hasPose: false, lastPoseAt: Date.now(), reconnectTimer: null,
      lastShotSeq: 0, lastShotAt: 0,
      health: PLAYER_MAX_HEALTH, alive: true, respawnTimer: null,
    };
    room.players.set(player.id, player);
    conn.roomId = room.id;
    const session = this.sessions.get(conn.token);
    if (session) session.roomId = room.id;
    return player;
  }

  private sendMatchStart(conn: ArenaConnection, room: ArenaRoom, self: ArenaPlayer, invited = false): void {
    conn.send({
      type: 'matchStart',
      roomId: room.id,
      ...(invited ? { invited: true } : {}),
      self: { id: self.id, name: self.name, health: self.health, alive: self.alive },
      players: [...room.players.values()].filter((peer) => peer.id !== self.id).map((peer) => this.publicPlayer(peer)),
    });
  }

  private sendOnlinePlayers(conn: ArenaConnection): void {
    const players = [...this.sessions.values()]
      .filter((session) => session.playerId !== conn.playerId && session.connection?.active && this.isCurrentSession(session.connection))
      .map((session) => ({ playerId: session.playerId, name: session.name, inRoom: Boolean(session.roomId), canInvite: !session.roomId }));
    conn.send({ type: 'onlinePlayers', players });
  }

  private broadcastOnlinePlayers(): void {
    for (const conn of this.connections) {
      if (conn.playerId && this.isCurrentSession(conn)) this.sendOnlinePlayers(conn);
    }
  }

  private sessionForPlayer(playerId: string): ArenaSession | undefined {
    return [...this.sessions.values()].find((session) => session.playerId === playerId);
  }

  private invitePlayer(conn: ArenaConnection, msg: Record<string, unknown>): void {
    if (conn.roomId) return void conn.send({ type: 'inviteError', code: 'busy', message: 'Saia da partida antes de convidar.' });
    if (typeof msg.playerId !== 'string' || msg.playerId.length > 128 || msg.playerId === conn.playerId) {
      return void conn.send({ type: 'inviteError', code: 'invalid_target', message: 'Jogador inválido.' });
    }
    const target = this.sessionForPlayer(msg.playerId);
    const targetConn = target?.connection;
    if (!target || !targetConn || !this.isCurrentSession(targetConn)) {
      return void conn.send({ type: 'inviteError', code: 'offline', message: 'Esse jogador não está mais online.' });
    }
    if (target.roomId || targetConn.roomId) {
      return void conn.send({ type: 'inviteError', code: 'busy', message: 'Esse jogador já está em treinamento.' });
    }
    if ([...this.invites.values()].some((invite) => invite.toPlayerId === target.playerId)) {
      return void conn.send({ type: 'inviteError', code: 'invite_pending', message: 'Esse jogador já tem um convite pendente.' });
    }
    if ([...this.invites.values()].filter((invite) => invite.fromPlayerId === conn.playerId).length >= 3) {
      return void conn.send({ type: 'inviteError', code: 'invite_limit', message: 'Aguarde uma resposta antes de enviar mais convites.' });
    }

    const id = newToken();
    const expiresTimer = setTimeout(() => this.expireInvite(id), 30_000);
    expiresTimer.unref?.();
    this.invites.set(id, { id, fromPlayerId: conn.playerId, toPlayerId: target.playerId, expiresTimer });
    targetConn.send({ type: 'trainingInvite', inviteId: id, fromPlayerId: conn.playerId, fromName: conn.name, expiresIn: 30_000 });
    conn.send({ type: 'inviteSent', playerId: target.playerId, playerName: target.name });
  }

  private acceptInvite(conn: ArenaConnection, msg: Record<string, unknown>): void {
    const invite = typeof msg.inviteId === 'string' ? this.invites.get(msg.inviteId) : undefined;
    if (!invite || invite.toPlayerId !== conn.playerId) {
      return void conn.send({ type: 'inviteError', code: 'invite_missing', message: 'Esse convite expirou ou não é mais válido.' });
    }
    if (conn.roomId) return void conn.send({ type: 'inviteError', code: 'busy', message: 'Saia da partida atual antes de aceitar.' });
    const inviter = this.sessionForPlayer(invite.fromPlayerId);
    const inviterConn = inviter?.connection;
    if (!inviter || !inviterConn || !this.isCurrentSession(inviterConn) || inviter.roomId || inviterConn.roomId) {
      this.clearInvite(invite.id);
      conn.send({ type: 'inviteError', code: 'inviter_unavailable', message: 'Quem convidou não está mais disponível.' });
      inviterConn?.send({ type: 'inviteExpired', playerName: conn.name });
      return;
    }
    if (this.rooms.size >= this.maxRooms) {
      this.clearInvite(invite.id);
      conn.send({ type: 'inviteError', code: 'server_full', message: 'O servidor está cheio no momento.' });
      inviterConn.send({ type: 'inviteError', code: 'server_full', message: 'O servidor está cheio no momento.' });
      return;
    }

    this.clearInvite(invite.id);
    let id = newRoomCode();
    while (this.rooms.has(id)) id = newRoomCode();
    const room: ArenaRoom = { id, inviteOnly: true, players: new Map() };
    this.rooms.set(id, room);
    const inviterPlayer = this.addPlayerToRoom(inviterConn, room, 0);
    const invitedPlayer = this.addPlayerToRoom(conn, room, 1);
    this.sendMatchStart(inviterConn, room, inviterPlayer, true);
    this.sendMatchStart(conn, room, invitedPlayer, true);
    this.broadcastOnlinePlayers();
  }

  private declineInvite(conn: ArenaConnection, msg: Record<string, unknown>): void {
    const invite = typeof msg.inviteId === 'string' ? this.invites.get(msg.inviteId) : undefined;
    if (!invite || invite.toPlayerId !== conn.playerId) {
      return void conn.send({ type: 'inviteError', code: 'invite_missing', message: 'Esse convite expirou ou não é mais válido.' });
    }
    this.clearInvite(invite.id);
    const inviter = this.sessionForPlayer(invite.fromPlayerId)?.connection;
    inviter?.send({ type: 'inviteDeclined', playerName: conn.name });
    conn.send({ type: 'inviteDeclinedSent' });
  }

  private clearInvite(id: string): void {
    const invite = this.invites.get(id);
    if (!invite) return;
    clearTimeout(invite.expiresTimer);
    this.invites.delete(id);
  }

  private expireInvite(id: string): void {
    const invite = this.invites.get(id);
    if (!invite) return;
    this.invites.delete(id);
    this.sessionForPlayer(invite.fromPlayerId)?.connection?.send({ type: 'inviteExpired' });
    this.sessionForPlayer(invite.toPlayerId)?.connection?.send({ type: 'inviteExpired' });
  }

  private cancelInvitesFor(playerId: string): void {
    for (const invite of [...this.invites.values()]) {
      if (invite.fromPlayerId !== playerId && invite.toPlayerId !== playerId) continue;
      this.clearInvite(invite.id);
      const otherId = invite.fromPlayerId === playerId ? invite.toPlayerId : invite.fromPlayerId;
      this.sessionForPlayer(otherId)?.connection?.send({ type: 'inviteExpired' });
    }
  }

  private handlePose(conn: ArenaConnection, msg: Record<string, unknown>): void {
    const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
    const player = room?.players.get(conn.playerId);
    if (!room || !player || player.connection !== conn) {
      conn.error('not_in_room', 'Entre em uma sala antes de enviar pose.');
      return;
    }
    if (!player.alive) return;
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

  private handleShot(conn: ArenaConnection, msg: Record<string, unknown>): void {
    const room = conn.roomId ? this.rooms.get(conn.roomId) : undefined;
    const player = room?.players.get(conn.playerId);
    if (!room || !player || player.connection !== conn) {
      conn.error('not_in_room', 'Entre em uma sala antes de enviar efeitos de disparo.');
      return;
    }
    if (!player.alive) {
      conn.error('player_eliminated', 'Aguarde o respawn para voltar a atirar.');
      return;
    }
    if (!isValidShot(msg)) {
      conn.error('shot_invalid', 'Dados do disparo inválidos ou fora dos limites.');
      return;
    }
    if (msg.seq <= player.lastShotSeq) {
      conn.error('sequence_stale', 'A sequência do disparo deve ser crescente.');
      return;
    }
    const now = Date.now();
    if (player.slot !== msg.slot) {
      conn.error('shot_invalid', 'A arma do disparo não corresponde à arma equipada.');
      return;
    }
    if (player.hasPose && now - player.lastPoseAt > POSE_FRESH_MS) {
      conn.error('shot_invalid', 'A posição do atirador está desatualizada.');
      return;
    }
    if (now - player.lastShotAt < (SHOT_COOLDOWN_MS[msg.slot] ?? 520)) {
      conn.error('rate_limited', 'Disparos rápidos demais.');
      return;
    }
    if (player.hasPose && Math.hypot(msg.muzzle.x - player.x, msg.muzzle.z - player.z) > SHOT_ORIGIN_TOLERANCE) {
      conn.error('shot_invalid', 'A origem do disparo não corresponde à posição do jogador.');
      return;
    }
    const points = [...msg.ends, ...msg.impacts];
    if (points.some((point) => distance3D(msg.muzzle, point) > MAX_SHOT_DISTANCE)) {
      conn.error('shot_invalid', 'O disparo excede o alcance visual permitido.');
      return;
    }

    player.lastShotSeq = msg.seq;
    player.lastShotAt = now;
    this.broadcast(room, {
      type: 'shot',
      playerId: player.id,
      name: player.name,
      seq: msg.seq,
      slot: msg.slot,
      muzzle: msg.muzzle,
      ends: msg.ends,
      impacts: msg.impacts,
    }, player.id);
    this.resolveDamage(room, player, msg);
  }

  private resolveDamage(
    room: ArenaRoom,
    shooter: ArenaPlayer,
    shot: Record<string, unknown> & { slot: number; muzzle: Point3D; ends: Point3D[] },
  ): void {
    const damageByTarget = new Map<string, { damage: number; head: boolean }>();
    for (const end of shot.ends) {
      let closest: { player: ArenaPlayer; t: number; head: boolean } | undefined;
      for (const target of room.players.values()) {
        if (target.id === shooter.id || !target.alive || !target.hasPose || Date.now() - target.lastPoseAt > POSE_FRESH_MS) continue;
        const intersection = segmentPlayerHit(shot.muzzle, end, target);
        if (!intersection || (closest && intersection.t >= closest.t) || isOccluded(shot.muzzle, end, intersection.t)) continue;
        closest = { player: target, ...intersection };
      }
      if (!closest) continue;
      const targetDamage = damageByTarget.get(closest.player.id) ?? { damage: 0, head: false };
      targetDamage.damage += Math.round(SHOT_DAMAGE[shot.slot] * (closest.head ? HEAD_MULTIPLIER : 1));
      targetDamage.head ||= closest.head;
      damageByTarget.set(closest.player.id, targetDamage);
    }

    for (const [targetId, result] of damageByTarget) {
      const target = room.players.get(targetId);
      if (!target?.alive) continue;
      const damage = Math.min(target.health, result.damage);
      target.health = Math.max(0, target.health - result.damage);
      target.alive = target.health > 0;
      const eliminated = !target.alive;
      this.broadcast(room, {
        type: 'playerDamaged', attackerId: shooter.id, victimId: target.id,
        damage, health: target.health, head: result.head, eliminated,
      });
      if (eliminated) this.scheduleRespawn(room, target);
    }
  }

  private scheduleRespawn(room: ArenaRoom, player: ArenaPlayer): void {
    if (player.respawnTimer) clearTimeout(player.respawnTimer);
    player.respawnTimer = setTimeout(() => {
      player.respawnTimer = null;
      if (room.players.get(player.id) !== player || player.alive) return;
      player.health = PLAYER_MAX_HEALTH;
      player.alive = true;
      player.x = -6 + player.seat * 4;
      player.y = 0;
      player.z = 0;
      player.hasPose = false;
      player.moving = false;
      player.stance = 'standing';
      this.broadcast(room, { type: 'playerRespawn', player: this.publicPlayer(player) });
    }, RESPAWN_DELAY_MS);
    player.respawnTimer.unref?.();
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
    this.broadcastOnlinePlayers();
  }

  private removePlayer(room: ArenaRoom, player: ArenaPlayer): void {
    if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
    if (player.respawnTimer) clearTimeout(player.respawnTimer);
    room.players.delete(player.id);
    this.broadcast(room, { type: 'playerLeft', playerId: player.id });
    const session = [...this.sessions.values()].find((candidate) => candidate.playerId === player.id);
    if (session) session.roomId = null;
    if (room.players.size === 0) this.rooms.delete(room.id);
    this.broadcastOnlinePlayers();
  }

  private onClose(conn: ArenaConnection): void {
    this.connections.delete(conn);
    const session = this.sessions.get(conn.token);
    if (!session || session.connection !== conn) return;
    this.cancelInvitesFor(session.playerId);
    session.connection = null;
    session.expiresAt = Date.now() + this.reconnectGraceMs;
    session.expiryTimer = setTimeout(() => this.expireSession(session), this.reconnectGraceMs);
    session.expiryTimer.unref?.();

    const player = this.playerFor(session);
    if (player && player.connection === conn) {
      player.connection = null;
      player.reconnectTimer = session.expiryTimer;
    }
    this.broadcastOnlinePlayers();
  }

  private expireSession(session: ArenaSession): void {
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
    const room = session.roomId ? this.rooms.get(session.roomId) : undefined;
    const player = room?.players.get(session.playerId);
    if (room && player && !player.connection) this.removePlayer(room, player);
    this.cancelInvitesFor(session.playerId);
    this.sessions.delete(session.token);
    this.broadcastOnlinePlayers();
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
      health: player.health,
      alive: player.alive,
    };
  }

  private broadcast(room: ArenaRoom, payload: unknown, exceptPlayerId?: string): void {
    for (const player of room.players.values()) {
      if (player.id !== exceptPlayerId) player.connection?.send(payload);
    }
  }

  close(): void {
    this.server.removeListener('upgrade', this.upgradeListener);
    for (const invite of this.invites.values()) clearTimeout(invite.expiresTimer);
    this.invites.clear();
    for (const session of this.sessions.values()) {
      if (session.expiryTimer) clearTimeout(session.expiryTimer);
    }
    for (const room of this.rooms.values()) {
      for (const player of room.players.values()) {
        if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
        if (player.respawnTimer) clearTimeout(player.respawnTimer);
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

interface Point3D { x: number; y: number; z: number }

function isPoint3D(value: unknown): value is Point3D {
  return isRecord(value) && isFiniteNumber(value.x) && Math.abs(value.x) <= 80 &&
    isFiniteNumber(value.y) && value.y >= -5 && value.y <= 40 &&
    isFiniteNumber(value.z) && Math.abs(value.z) <= 80;
}

function distance3D(a: Point3D, b: Point3D): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function segmentPlayerHit(start: Point3D, end: Point3D, player: ArenaPlayer): { t: number; head: boolean } | undefined {
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const a = dx * dx + dz * dz;
  if (a < 1e-8) return undefined;
  const ox = start.x - player.x;
  const oz = start.z - player.z;
  const b = 2 * (ox * dx + oz * dz);
  const c = ox * ox + oz * oz - PLAYER_RADIUS * PLAYER_RADIUS;
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) return undefined;
  const root = Math.sqrt(discriminant);
  let low = Math.max(0, (-b - root) / (2 * a));
  let high = Math.min(1, (-b + root) / (2 * a));
  if (low > high) return undefined;

  const crouched = player.stance === 'crouch' || player.stance === 'crouchWalk';
  const height = player.stance === 'prone' ? 0.82 : crouched ? 1.35 : 1.92;
  const dy = end.y - start.y;
  if (Math.abs(dy) < 1e-8) {
    if (start.y < player.y + 0.08 || start.y > player.y + height) return undefined;
  } else {
    const y0 = (player.y + 0.08 - start.y) / dy;
    const y1 = (player.y + height - start.y) / dy;
    low = Math.max(low, Math.min(y0, y1));
    high = Math.min(high, Math.max(y0, y1));
    if (low > high || high < 0 || low > 1) return undefined;
    low = Math.max(0, low);
  }
  const hitY = start.y + dy * low;
  const headThreshold = player.y + (player.stance === 'prone' ? 0.62 : crouched ? 1.08 : 1.52);
  return { t: low, head: hitY >= headThreshold };
}

function isOccluded(start: Point3D, end: Point3D, targetT: number): boolean {
  const blockers: Array<[number, number, number, number, number, number]> = [
    [-20, 1.9, 0, 0.5, 3.8, 40], [20, 1.9, 0, 0.5, 3.8, 40],
    [0, 1.9, -20, 40, 3.8, 0.5], [0, 1.9, 20, 40, 3.8, 0.5],
    ...TRAINING_CRATES.map(([x, z, w, h, d]) => [x, h / 2, z, w, h, d] as [number, number, number, number, number, number]),
  ];
  const delta = [end.x - start.x, end.y - start.y, end.z - start.z];
  const origin = [start.x, start.y, start.z];
  for (const [x, y, z, w, h, d] of blockers) {
    const center = [x, y, z], half = [w / 2, h / 2, d / 2];
    let entry = 0, exit = targetT, intersects = true;
    for (let axis = 0; axis < 3; axis++) {
      const min = center[axis] - half[axis], max = center[axis] + half[axis];
      if (Math.abs(delta[axis]) < 1e-8) {
        if (origin[axis] < min || origin[axis] > max) { intersects = false; break; }
        continue;
      }
      let near = (min - origin[axis]) / delta[axis];
      let far = (max - origin[axis]) / delta[axis];
      if (near > far) [near, far] = [far, near];
      entry = Math.max(entry, near);
      exit = Math.min(exit, far);
      if (entry > exit) { intersects = false; break; }
    }
    if (intersects && exit >= 0 && entry < targetT - 1e-5) return true;
  }
  return false;
}

function isValidShot(msg: Record<string, unknown>): msg is Record<string, unknown> & {
  seq: number; slot: number; muzzle: Point3D; ends: Point3D[]; impacts: Point3D[];
} {
  return isFiniteNumber(msg.seq) && Number.isSafeInteger(msg.seq) && msg.seq > 0 &&
    Number.isInteger(msg.slot) && (msg.slot as number) >= 0 && (msg.slot as number) < 8 && msg.slot !== 2 && msg.slot !== 5 &&
    isPoint3D(msg.muzzle) && Array.isArray(msg.ends) && msg.ends.length >= 1 && msg.ends.length <= 9 && msg.ends.every(isPoint3D) &&
    Array.isArray(msg.impacts) && msg.impacts.length <= 9 && msg.impacts.every(isPoint3D);
}

function isValidPose(msg: Record<string, unknown>): msg is Record<string, unknown> & ArenaPose {
  return isFiniteNumber(msg.seq) && Number.isSafeInteger(msg.seq) && msg.seq > 0 &&
    isFiniteNumber(msg.x) && isFiniteNumber(msg.y) && isFiniteNumber(msg.z) &&
    isFiniteNumber(msg.yaw) && Math.abs(msg.yaw) <= 36_000 &&
    isFiniteNumber(msg.pitch) && msg.pitch >= -90 && msg.pitch <= 90 &&
    Number.isInteger(msg.slot) && (msg.slot as number) >= 0 && (msg.slot as number) < 8 && msg.slot !== 5 &&
    typeof msg.skin === 'string' && msg.skin.length > 0 && msg.skin.length <= 32 &&
    typeof msg.moving === 'boolean' &&
    typeof msg.stance === 'string' && msg.stance.length > 0 && msg.stance.length <= 24;
}
