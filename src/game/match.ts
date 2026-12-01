import { BALL, FIELD, MATCH, PLAYER } from './constants.js';
import {
  createBall,
  resolvePlayerBall,
  separatePlayers,
  stepBall,
  tryKick,
  type Ball,
  type GoalLine,
} from './physics.js';
import { clamp, clampLength, distance, length, normalize, type Vec2 } from './vec2.js';

export type Team = 'home' | 'away';
export type Character = 'B' | 'J' | 'N' | 'D';
export type PlayerAction = 'kick' | 'pass' | 'highPass' | 'lowPass' | 'juggle' | 'flip' | 'call';
export type Phase = 'kickoff' | 'playing' | 'goal' | 'halfTime' | 'fullTime';
export type MatchEndReason = 'time' | 'scoreLimit' | 'abandoned';

export interface InputState {
  move: Vec2;
  sprint: boolean;
  protect: boolean;
  kick: boolean;
  action?: PlayerAction;
  seq: number;
}

export interface PlayerEntity {
  id: string;
  name: string;
  character: Character;
  team: Team;
  number: number;
  pos: Vec2;
  vel: Vec2;
  facing: Vec2;
  stamina: number;
  lastSeq: number;
  kickCooldown: number;
  action: PlayerAction | null;
  actionTimer: number;
}

export interface Score {
  home: number;
  away: number;
}

export type MatchEvent =
  | { type: 'kickoff'; team: Team }
  | {
      type: 'goal';
      team: Team;
      scorerId: string | null;
      scorerName: string | null;
      score: Score;
      ownGoal: boolean;
    }
  | { type: 'kick'; playerId: string; team: Team }
  | { type: 'halfTime'; score: Score }
  | { type: 'fullTime'; score: Score; winner: Team | 'draw'; reason: MatchEndReason };

/** Posições base do time da casa (atacando para a direita). */
const FORMATION: Vec2[] = [
  { x: 7, y: FIELD.width / 2 },
  { x: 22, y: 10 },
  { x: 22, y: FIELD.width / 2 },
  { x: 22, y: FIELD.width - 10 },
  { x: 40, y: 10 },
  { x: 40, y: FIELD.width / 2 },
  { x: 40, y: FIELD.width - 10 },
  { x: 53, y: 18 },
  { x: 53, y: FIELD.width / 2 },
  { x: 53, y: FIELD.width - 18 },
  { x: 48, y: FIELD.width / 2 },
];

const ZERO_INPUT: InputState = { move: { x: 0, y: 0 }, sprint: false, protect: false, kick: false, seq: 0 };

const CHARACTER_RULES: Record<Character, { speed: number; sprintSpeed: number; kickPower: number }> = {
  B: { speed: 1, sprintSpeed: 1, kickPower: 19 },
  J: { speed: 1.02, sprintSpeed: 1.02, kickPower: 17 },
  N: { speed: 1.03, sprintSpeed: 1.04, kickPower: 22 },
  D: { speed: 1.04, sprintSpeed: 1.085, kickPower: 19 },
};

/**
 * Partida autoritativa. O cliente só manda intenção (`move`, `sprint`, `kick`);
 * posição, velocidade, placar e tempo são sempre calculados aqui.
 */
export class Match {
  phase: Phase = 'kickoff';
  /** Tempo jogado, em segundos (pausas não contam). */
  clock = 0;
  phaseTimer: number = MATCH.kickoffDelay;
  score: Score = { home: 0, away: 0 };
  ball: Ball = createBall();
  tickCount = 0;

  readonly players = new Map<string, PlayerEntity>();
  private readonly inputs = new Map<string, InputState>();
  private readonly events: MatchEvent[] = [];
  private halfTimePlayed = false;
  private kickoffTeam: Team = 'home';
  private endReason: MatchEndReason = 'time';

  constructor(
    readonly duration = 300,
    readonly scoreLimit = 5,
  ) {}

  // ------------------------------------------------------------------ jogadores

  addPlayer(id: string, name: string, team: Team, character: Character = 'B'): PlayerEntity {
    const sameTeam = [...this.players.values()].filter((p) => p.team === team).length;
    const player: PlayerEntity = {
      id,
      name,
      character,
      team,
      number: this.pickNumber(team),
      pos: { x: 0, y: 0 },
      vel: { x: 0, y: 0 },
      facing: { x: team === 'home' ? 1 : -1, y: 0 },
      stamina: PLAYER.staminaMax,
      lastSeq: 0,
      kickCooldown: 0,
      action: null,
      actionTimer: 0,
    };

    const slot = FORMATION[sameTeam % FORMATION.length] ?? FORMATION[0]!;
    player.pos = this.formationPosition(slot, team);

    this.players.set(id, player);
    this.inputs.set(id, { ...ZERO_INPUT });
    return player;
  }

  removePlayer(id: string): void {
    this.players.delete(id);
    this.inputs.delete(id);
  }

  /** Usado quando o jogador reconecta com outro nome. */
  renamePlayer(id: string, name: string): void {
    const player = this.players.get(id);
    if (player) player.name = name;
  }

  private pickNumber(team: Team): number {
    const used = new Set(
      [...this.players.values()].filter((p) => p.team === team).map((p) => p.number),
    );
    for (let n = 1; n <= 11; n++) if (!used.has(n)) return n;
    return 0;
  }

  private formationPosition(base: Vec2, team: Team): Vec2 {
    return team === 'home'
      ? { x: base.x, y: base.y }
      : { x: FIELD.length - base.x, y: FIELD.width - base.y };
  }

  // -------------------------------------------------------------------- inputs

  /** Recebe a intenção do jogador. Valores são saneados aqui (anti-cheat básico). */
  setInput(id: string, partial: Partial<InputState>): void {
    const current = this.inputs.get(id);
    if (!current) return;

    const seq = Number.isFinite(partial.seq) ? Math.max(0, Math.floor(partial.seq!)) : current.seq;

    // Descarta pacotes fora de ordem (UDP-like semantics).
    if (seq < current.seq) return;

    const move = partial.move && Number.isFinite(partial.move.x) && Number.isFinite(partial.move.y)
      ? clampLength(partial.move, 1)
      : current.move;

    this.inputs.set(id, {
      move,
      sprint: partial.sprint ?? current.sprint,
      protect: partial.protect ?? current.protect,
      kick: partial.kick ?? false,
      seq,
      action: partial.action,
    });
  }

  clearInput(id: string): void {
    const current = this.inputs.get(id);
    if (!current) return;
    this.inputs.set(id, { ...ZERO_INPUT, seq: current.seq });
  }

  // ---------------------------------------------------------------- simulação

  update(dt: number): void {
    this.tickCount++;
    if (this.phase === 'fullTime') return;

    switch (this.phase) {
      case 'kickoff': {
        this.phaseTimer -= dt;
        if (this.phaseTimer <= 0) {
          this.phase = 'playing';
          this.phaseTimer = 0;
          this.events.push({ type: 'kickoff', team: this.kickoffTeam });
        }
        break;
      }
      case 'goal': {
        this.phaseTimer -= dt;
        if (this.phaseTimer <= 0) {
          this.resetPositions(this.kickoffTeam);
          this.phase = 'kickoff';
          this.phaseTimer = MATCH.kickoffDelay;
        }
        break;
      }
      case 'halfTime': {
        this.phaseTimer -= dt;
        if (this.phaseTimer <= 0) {
          this.resetPositions(this.kickoffTeam);
          this.phase = 'kickoff';
          this.phaseTimer = MATCH.kickoffDelay;
        }
        break;
      }
      case 'playing': {
        this.clock += dt;
        this.updatePlayers(dt);

        const bodies = [...this.players.values()];
        for (const p of bodies) resolvePlayerBall(p, this.ball);
        separatePlayers(bodies);

        const goal = stepBall(this.ball, dt);
        if (goal) this.handleGoal(goal);
        else this.checkClock();
        break;
      }
      default:
        break;
    }

    // O cooldown de chute roda sempre, inclusive nas pausas.
    for (const p of this.players.values()) {
      p.kickCooldown = Math.max(0, p.kickCooldown - dt);
    }
  }

  private updatePlayers(dt: number): void {
    const frozen = this.phase === 'fullTime';

    for (const p of this.players.values()) {
      const input = this.inputs.get(p.id) ?? ZERO_INPUT;
      let target: Vec2 = { x: 0, y: 0 };

      if (!frozen) {
        const dir = clampLength(input.move, 1);
        const wantsToMove = length(dir) > 0.1;
        const rules = CHARACTER_RULES[p.character];
        const sprinting = input.sprint && !input.protect && p.stamina > 0 && wantsToMove;
        const speed = (sprinting ? PLAYER.sprintSpeed : PLAYER.speed) * (sprinting ? rules.sprintSpeed : rules.speed);

        target = { x: dir.x * speed, y: dir.y * speed };

        if (sprinting) p.stamina = Math.max(0, p.stamina - PLAYER.sprintDrain * dt);
        else p.stamina = Math.min(PLAYER.staminaMax, p.stamina + PLAYER.staminaRegen * dt);

        if (wantsToMove) p.facing = normalize(dir);

        // Uma mensagem pode carregar `kick` por compatibilidade ou uma ação
        // explícita. A ação explícita tem precedência para não chutar duas vezes.
        if (this.phase === 'playing') {
          if (input.action) this.handleAction(p, input.action);
          else if (input.kick) this.handleAction(p, 'kick');
        }
        if (input.action || input.kick) this.inputs.set(p.id, { ...input, action: undefined, kick: false });
      } else {
        p.stamina = Math.min(PLAYER.staminaMax, p.stamina + PLAYER.staminaRegen * dt);
      }

      const blend = 1 - Math.exp(-PLAYER.acceleration * dt);
      p.vel.x += (target.x - p.vel.x) * blend;
      p.vel.y += (target.y - p.vel.y) * blend;

      p.pos.x = clamp(p.pos.x + p.vel.x * dt, PLAYER.radius, FIELD.length - PLAYER.radius);
      p.pos.y = clamp(p.pos.y + p.vel.y * dt, PLAYER.radius, FIELD.width - PLAYER.radius);

      p.lastSeq = input.seq;
      p.actionTimer = Math.max(0, p.actionTimer - dt);
      if (p.actionTimer === 0) p.action = null;
    }
  }

  private handleAction(player: PlayerEntity, action: PlayerAction): void {
    player.action = action;
    player.actionTimer = action === 'flip' ? 2.4 : action === 'juggle' ? 1.2 : action === 'call' ? 0.65 : 0.55;
    if (action === 'kick' || action === 'pass' || action === 'highPass' || action === 'lowPass') {
      const base = CHARACTER_RULES[player.character].kickPower;
      const power = base * (action === 'highPass' ? 1.08 : action === 'lowPass' ? 0.78 : action === 'pass' ? 0.86 : 1);
      this.handleKick(player, power);
    }
  }

  private handleKick(player: PlayerEntity, power: number = PLAYER.kickPower): void {
    if (player.kickCooldown > 0) return;
    const touched = tryKick(player, this.ball, power);
    if (!touched) return;
    player.kickCooldown = PLAYER.kickCooldown;
    this.events.push({ type: 'kick', playerId: player.id, team: player.team });
  }

  private handleGoal(line: GoalLine): void {
    // O time da casa defende a linha esquerda e ataca a direita.
    const scoringTeam: Team = line === 'right' ? 'home' : 'away';
    const concededTeam: Team = scoringTeam === 'home' ? 'away' : 'home';

    this.score[scoringTeam] += 1;

    const toucherId = this.ball.lastTouchId;
    const toucher = toucherId ? this.players.get(toucherId) : undefined;
    const ownGoal = !!toucher && toucher.team !== scoringTeam;

    this.events.push({
      type: 'goal',
      team: scoringTeam,
      scorerId: ownGoal ? null : (toucher?.id ?? null),
      scorerName: ownGoal ? null : (toucher?.name ?? null),
      score: { ...this.score },
      ownGoal,
    });

    this.ball.lastTouchId = null;
    this.ball.lastTouchTeam = null;
    this.kickoffTeam = concededTeam;

    if (this.score[scoringTeam] >= this.scoreLimit) {
      this.endReason = 'scoreLimit';
      this.finish();
      return;
    }

    this.phase = 'goal';
    this.phaseTimer = MATCH.goalCelebration;
  }

  private checkClock(): void {
    if (this.clock >= this.duration) {
      this.endReason = 'time';
      this.finish();
      return;
    }

    if (!this.halfTimePlayed && this.clock >= this.duration / 2) {
      this.halfTimePlayed = true;
      this.phase = 'halfTime';
      this.phaseTimer = MATCH.halfTime;
      this.kickoffTeam = this.kickoffTeam === 'home' ? 'away' : 'home';
      this.events.push({ type: 'halfTime', score: { ...this.score } });
    }
  }

  private finish(): void {
    this.phase = 'fullTime';
    this.phaseTimer = 0;
    const { home, away } = this.score;
    this.events.push({
      type: 'fullTime',
      score: { ...this.score },
      winner: home === away ? 'draw' : home > away ? 'home' : 'away',
      reason: this.endReason,
    });
  }

  /** Encerra a partida antes do tempo (ex.: todo mundo saiu). */
  abandon(): void {
    if (this.phase === 'fullTime') return;
    this.endReason = 'abandoned';
    this.finish();
  }

  // ------------------------------------------------------------------ utilidades

  resetPositions(kickoffTeam: Team = 'home'): void {
    this.ball = createBall();
    this.kickoffTeam = kickoffTeam;

    let homeIndex = 0;
    let awayIndex = 0;

    for (const p of this.players.values()) {
      const slot =
        p.team === 'home' ? FORMATION[homeIndex++ % FORMATION.length]! : FORMATION[awayIndex++ % FORMATION.length]!;
      p.pos = this.formationPosition(slot, p.team);
      p.vel = { x: 0, y: 0 };
      p.facing = { x: p.team === 'home' ? 1 : -1, y: 0 };
      p.stamina = PLAYER.staminaMax;
      p.kickCooldown = 0;
      p.action = null;
      p.actionTimer = 0;
      this.clearInput(p.id);
    }

    // Quem tem o reinício coloca um jogador na marca central.
    const takers = [...this.players.values()].filter((p) => p.team === kickoffTeam);
    const taker = takers.sort((a, b) => distance(a.pos, this.ball.pos) - distance(b.pos, this.ball.pos))[0];
    if (taker) {
      taker.pos = {
        x: FIELD.length / 2 + (kickoffTeam === 'home' ? -1.2 : 1.2),
        y: FIELD.width / 2,
      };
    }
  }

  drainEvents(): MatchEvent[] {
    const out = this.events.slice();
    this.events.length = 0;
    return out;
  }

  get timeLeft(): number {
    return Math.max(0, this.duration - this.clock);
  }

  get teamSizes(): Record<Team, number> {
    let home = 0;
    let away = 0;
    for (const p of this.players.values()) p.team === 'home' ? home++ : away++;
    return { home, away };
  }

  get ballSpeed(): number {
    return length(this.ball.vel);
  }

  get ballRadius(): number {
    return BALL.radius;
  }
}
