import { DT, TICK_HZ } from '../game/constants.js';
import { logger } from '../logger.js';
import { newRoomCode } from '../utils/id.js';
import { Room, type RoomOptions } from './room.js';

export interface CreateRoomInput {
  name?: string;
  maxPlayers?: number;
  matchDuration?: number;
  scoreLimit?: number;
  matchmaking?: boolean;
}

export class RoomManager {
  readonly rooms = new Map<string, Room>();
  private timer: NodeJS.Timeout | null = null;
  private ticks = 0;
  private lagWarnings = 0;

  constructor(
    private readonly defaults: RoomOptions,
    private readonly maxRooms = 200,
    private readonly reconnectGraceMs = 60_000,
  ) {}

  create(input: CreateRoomInput = {}): Room | null {
    if (this.rooms.size >= this.maxRooms) return null;

    let code = newRoomCode();
    while (this.rooms.has(code)) code = newRoomCode();

    const options: RoomOptions = {
      name: (input.name ?? `Sala ${code}`).slice(0, 32),
      maxPlayers: clampInt(input.maxPlayers ?? this.defaults.maxPlayers, 2, 4),
      matchDuration: clampInt(input.matchDuration ?? this.defaults.matchDuration, 60, 1800),
      scoreLimit: clampInt(input.scoreLimit ?? this.defaults.scoreLimit, 1, 20),
      matchmaking: input.matchmaking ?? false,
    };

    const room = new Room(code, options, this.reconnectGraceMs);
    this.rooms.set(code, room);
    logger.info(`[sala ${code}] criada "${options.name}" (${options.maxPlayers} vagas)`);
    return room;
  }

  findMatch(): Room | null {
    const open = [...this.rooms.values()].find(
      (room) => room.options.matchmaking && room.status === 'lobby' && room.playerCount < room.options.maxPlayers,
    );
    if (open) return open;
    return this.create({ name: 'Busca de partida — 4 jogadores', maxPlayers: 4, matchmaking: true });
  }

  get(id: string): Room | undefined {
    return this.rooms.get(id.toUpperCase());
  }

  list(): ReturnType<Room['toPublicInfo']>[] {
    return [...this.rooms.values()]
      .filter((r) => r.playerCount > 0)
      .map((r) => r.toPublicInfo());
  }

  get playerCount(): number {
    let total = 0;
    for (const room of this.rooms.values()) total += room.connectedCount;
    return total;
  }

  /** Inicia o loop autoritativo global (um timer para todas as salas). */
  start(): void {
    if (this.timer) return;

    let last = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      const elapsed = (now - last) / 1000;
      last = now;

      // Evita "espiral da morte" se o processo ficou travado.
      const dt = Math.min(elapsed, 0.25);
      if (elapsed > 0.5 && this.lagWarnings++ < 5) {
        logger.warn(`Tick atrasado em ${(elapsed * 1000).toFixed(0)}ms — usando dt=${dt.toFixed(3)}`);
      }

      this.ticks++;
      for (const room of this.rooms.values()) room.tick(dt);

      if (this.ticks % TICK_HZ === 0) this.cleanup();
    }, DT * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private cleanup(): void {
    for (const [id, room] of this.rooms) {
      if (room.isEmptyFor(60)) {
        this.rooms.delete(id);
        logger.info(`[sala ${id}] removida por inatividade`);
      }
    }
  }

  get tickCount(): number {
    return this.ticks;
  }
}

function clampInt(value: number, min: number, max: number): number {
  const n = Math.trunc(value);
  return n < min ? min : n > max ? max : n;
}
