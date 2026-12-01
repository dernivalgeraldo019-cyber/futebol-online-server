import { SNAPSHOT_HZ } from '../game/constants.js';
import { Match, type MatchEvent, type Team } from '../game/match.js';
import { logger } from '../logger.js';

export interface Client {
  readonly id: string;
  name: string;
  send(payload: unknown): void;
}

export interface RoomPlayer {
  id: string;
  name: string;
  character: Character;
  team: Team;
  ready: boolean;
  connected: boolean;
  number: number;
  client: Client | null;
  dropTimer: NodeJS.Timeout | null;
}

export interface RoomOptions {
  name: string;
  maxPlayers: number;
  matchDuration: number;
  scoreLimit: number;
  matchmaking?: boolean;
}

export type Character = 'B' | 'J' | 'N' | 'D';
const CHARACTERS: Character[] = ['B', 'J', 'N', 'D'];

export type RoomStatus = 'lobby' | 'playing' | 'finished';

export interface JoinResult {
  ok: boolean;
  error?: string;
  character?: Character;
  team?: Team;
}

const round = (n: number): number => Math.round(n * 100) / 100;

export class Room {
  readonly players = new Map<string, RoomPlayer>();
  status: RoomStatus = 'lobby';
  match: Match | null = null;
  readonly createdAt = Date.now();

  private snapshotTimer = 0;
  private finishTimer = 0;
  private emptySince: number | null = null;
  private matchmakingTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly id: string,
    readonly options: RoomOptions,
    private readonly reconnectGraceMs = 60_000,
  ) {}

  // --------------------------------------------------------------- lobby

  get playerCount(): number {
    return this.players.size;
  }

  get connectedCount(): number {
    let n = 0;
    for (const p of this.players.values()) if (p.connected) n++;
    return n;
  }

  get teamSizes(): Record<Team, number> {
    let home = 0;
    let away = 0;
    for (const p of this.players.values()) p.team === 'home' ? home++ : away++;
    return { home, away };
  }

  hasPlayer(id: string): boolean {
    return this.players.has(id);
  }

  join(client: Client): JoinResult {
    if (this.players.size >= this.options.maxPlayers) {
      return { ok: false, error: 'Sala cheia.' };
    }
    if (this.players.has(client.id)) {
      return this.reconnect(client.id, client);
    }
    if (this.status !== 'lobby') {
      return { ok: false, error: 'A partida já começou nesta sala.' };
    }

    const sizes = this.teamSizes;
    const team: Team = sizes.home <= sizes.away ? 'home' : 'away';
    const usedCharacters = new Set([...this.players.values()].map((p) => p.character));
    const availableCharacters = CHARACTERS.filter((character) => !usedCharacters.has(character));
    const character = availableCharacters[Math.floor(Math.random() * availableCharacters.length)] ?? 'B';
    const usedNumbers = new Set(
      [...this.players.values()].filter((p) => p.team === team).map((p) => p.number),
    );
    let number = 0;
    for (let n = 1; n <= 11; n++) {
      if (!usedNumbers.has(n)) {
        number = n;
        break;
      }
    }

    this.players.set(client.id, {
      id: client.id,
      name: client.name,
      character,
      team,
      ready: false,
      connected: true,
      number,
      client,
      dropTimer: null,
    });

    this.emptySince = null;
    if (this.options.matchmaking) this.scheduleMatchmakingStart();
    if (this.options.matchmaking && this.players.size >= this.options.maxPlayers) this.startMatch();
    this.broadcastRoomState();
    logger.info(`[sala ${this.id}] ${client.name} entrou (${this.players.size}/${this.options.maxPlayers}) como ${character}`);
    return { ok: true, character, team };
  }

  reconnect(playerId: string, client: Client): JoinResult {
    const player = this.players.get(playerId);
    if (!player) return { ok: false, error: 'Jogador não encontrado nesta sala.' };

    if (player.dropTimer) {
      clearTimeout(player.dropTimer);
      player.dropTimer = null;
    }

    player.client = client;
    player.connected = true;
    player.name = client.name;
    this.match?.renamePlayer(playerId, client.name);

    this.emptySince = null;
    this.broadcastRoomState();
    logger.info(`[sala ${this.id}] ${client.name} reconectou`);

    if (this.match) {
      this.sendSnapshot(client);
    }
    return { ok: true };
  }

  leave(playerId: string): void {
    const player = this.players.get(playerId);
    if (!player) return;

    if (player.dropTimer) clearTimeout(player.dropTimer);
    this.players.delete(playerId);

    if (this.match) {
      this.match.removePlayer(playerId);
      this.checkAbandon();
    }

    this.broadcastRoomState();
    this.broadcast({ type: 'playerLeft', playerId, name: player.name });
    logger.info(`[sala ${this.id}] ${player.name} saiu (${this.players.size} restantes)`);

    if (this.players.size === 0) this.emptySince = Date.now();
    if (this.options.matchmaking && this.status === 'lobby' && this.players.size > 0) {
      this.scheduleMatchmakingStart();
    }
  }

  markDisconnected(playerId: string): void {
    const player = this.players.get(playerId);
    if (!player) return;

    player.connected = false;
    player.client = null;
    player.ready = false;

    if (this.status !== 'lobby') {
      // Durante a partida, segura a vaga por alguns segundos.
      this.match?.clearInput(playerId);
      player.dropTimer = setTimeout(() => {
        this.leave(playerId);
        this.broadcastRoomState();
      }, this.reconnectGraceMs);
      player.dropTimer.unref?.();
    } else {
      this.leave(playerId);
      return;
    }

    this.broadcastRoomState();
  }

  setTeam(playerId: string, team: Team): void {
    const player = this.players.get(playerId);
    if (!player || this.status !== 'lobby' || player.team === team) return;

    const sizes = this.teamSizes;
    const target = team === 'home' ? sizes.home : sizes.away;
    if (target >= 11) return;

    player.team = team;
    player.ready = false;
    this.broadcastRoomState();
  }

  setReady(playerId: string, ready: boolean): void {
    const player = this.players.get(playerId);
    if (!player || this.status !== 'lobby') return;
    player.ready = ready;
    this.broadcastRoomState();
    this.maybeStart();
  }

  private allReady(): boolean {
    for (const p of this.players.values()) {
      if (p.connected && !p.ready) return false;
    }
    return true;
  }

  private maybeStart(): void {
    const sizes = this.teamSizes;
    const total = sizes.home + sizes.away;
    if (this.status !== 'lobby' || total < 2) return;
    if (sizes.home === 0 || sizes.away === 0) return;
    if (!this.allReady()) return;
    this.startMatch();
  }

  private scheduleMatchmakingStart(): void {
    if (this.matchmakingTimer || this.status !== 'lobby') return;
    this.matchmakingTimer = setTimeout(() => {
      this.matchmakingTimer = null;
      if (this.status !== 'lobby') return;
      if (this.connectedCount >= this.options.maxPlayers) this.startMatch();
      else if (this.players.size > 0) this.scheduleMatchmakingStart();
    }, 8_000);
    this.matchmakingTimer.unref?.();
  }

  startMatch(): void {
    if (this.status !== 'lobby') return;
    if (this.matchmakingTimer) {
      clearTimeout(this.matchmakingTimer);
      this.matchmakingTimer = null;
    }
    const match = new Match(this.options.matchDuration, this.options.scoreLimit);

    for (const p of this.players.values()) {
      if (!p.connected) continue;
      match.addPlayer(p.id, p.name, p.team, p.character);
    }

    if (match.players.size < 2) {
      return;
    }

    match.resetPositions('home');
    this.match = match;
    this.status = 'playing';
    this.snapshotTimer = 0;
    this.finishTimer = 0;

    this.broadcast({ type: 'matchStart', roomId: this.id, duration: match.duration, scoreLimit: match.scoreLimit });
    this.broadcastRoomState();
    logger.info(`[sala ${this.id}] partida iniciada com ${match.players.size} jogadores`);
  }

  // ------------------------------------------------------------- partida

  setInput(playerId: string, input: { seq?: number; move?: { x: number; y: number }; sprint?: boolean; kick?: boolean }): void {
    if (!this.match || this.status !== 'playing') return;
    this.match.setInput(playerId, input);
  }

  tick(dt: number): void {
    if (this.status === 'playing' && this.match) {
      this.match.update(dt);
      this.flushEvents();

      this.snapshotTimer += dt;
      if (this.snapshotTimer >= 1 / SNAPSHOT_HZ) {
        this.snapshotTimer = 0;
        this.broadcastSnapshot();
      }

      if (this.match.phase === 'fullTime') {
        this.status = 'finished';
        this.finishTimer = 12;
      }
      return;
    }

    if (this.status === 'finished') {
      this.finishTimer -= dt;
      if (this.finishTimer <= 0) this.backToLobby();
    }
  }

  private flushEvents(): void {
    if (!this.match) return;
    for (const event of this.match.drainEvents()) {
      this.broadcast({ type: 'event', roomId: this.id, event });
      if (event.type === 'goal') {
        logger.info(`[sala ${this.id}] GOL de ${event.team} — ${event.score.home}x${event.score.away}`);
      }
      if (event.type === 'fullTime') {
        logger.info(`[sala ${this.id}] fim de jogo ${event.score.home}x${event.score.away} (${event.reason})`);
      }
    }
  }

  private checkAbandon(): void {
    if (!this.match) return;
    const connected = [...this.players.values()].filter((p) => p.connected).length;
    if (connected < 2 && this.status === 'playing') {
      this.match.abandon();
    }
  }

  private backToLobby(): void {
    this.status = 'lobby';
    this.match = null;
    this.finishTimer = 0;
    this.snapshotTimer = 0;

    for (const p of this.players.values()) p.ready = false;

    this.broadcast({ type: 'matchEnded', roomId: this.id });
    this.broadcastRoomState();
    logger.info(`[sala ${this.id}] de volta ao lobby`);
  }

  /** Remove a sala se estiver vazia há mais de `seconds`. */
  isEmptyFor(seconds: number): boolean {
    if (this.players.size > 0 || this.emptySince === null) return false;
    return (Date.now() - this.emptySince) / 1000 >= seconds;
  }

  // -------------------------------------------------------------- mensagens

  private broadcast(payload: unknown): void {
    for (const p of this.players.values()) {
      if (p.connected && p.client) p.client.send(payload);
    }
  }

  broadcastRoomState(): void {
    const players = [...this.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      character: p.character,
      team: p.team,
      ready: p.ready,
      connected: p.connected,
      number: p.number,
    }));

    const sizes = this.teamSizes;
    const canStart =
      this.status === 'lobby' &&
      players.length >= 2 &&
      sizes.home > 0 &&
      sizes.away > 0 &&
      players.every((p) => !p.connected || p.ready);

    this.broadcast({
      type: 'room',
      roomId: this.id,
      name: this.options.name,
      status: this.status,
      settings: {
        maxPlayers: this.options.maxPlayers,
        matchDuration: this.options.matchDuration,
        scoreLimit: this.options.scoreLimit,
        matchmaking: Boolean(this.options.matchmaking),
      },
      teams: sizes,
      canStart,
      players,
    });
  }

  private sendSnapshot(client: Client): void {
    if (!this.match) return;
    client.send(this.buildSnapshot());
  }

  private broadcastSnapshot(): void {
    if (!this.match) return;
    const snapshot = this.buildSnapshot();
    this.broadcast(snapshot);
  }

  private buildSnapshot(): Record<string, unknown> {
    const match = this.match!;
    return {
      type: 'snapshot',
      roomId: this.id,
      tick: match.tickCount,
      phase: match.phase,
      clock: round(match.clock),
      timeLeft: round(match.timeLeft),
      score: { ...match.score },
      ball: {
        x: round(match.ball.pos.x),
        y: round(match.ball.pos.y),
        vx: round(match.ball.vel.x),
        vy: round(match.ball.vel.y),
      },
      players: [...match.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        team: p.team,
        number: p.number,
        character: this.players.get(p.id)?.character ?? 'B',
        x: round(p.pos.x),
        y: round(p.pos.y),
        vx: round(p.vel.x),
        vy: round(p.vel.y),
        fx: round(p.facing.x),
        fy: round(p.facing.y),
        stamina: Math.round(p.stamina),
        seq: p.lastSeq,
      })),
    };
  }

  /** Resumo público da sala para o lobby. */
  toPublicInfo(): { id: string; name: string; players: number; maxPlayers: number; status: RoomStatus } {
    return {
      id: this.id,
      name: this.options.name,
      players: this.connectedCount,
      maxPlayers: this.options.maxPlayers,
      status: this.status,
    };
  }
}
