import { BALL, FIELD, PLAYER } from './constants.js';
import { clamp, distance, length, normalize, type Vec2 } from './vec2.js';

export interface Ball {
  pos: Vec2;
  vel: Vec2;
  /** Último jogador que tocou na bola (para creditar o gol). */
  lastTouchId: string | null;
  lastTouchTeam: 'home' | 'away' | null;
}

export type GoalLine = 'left' | 'right';

export function createBall(): Ball {
  return {
    pos: { x: FIELD.length / 2, y: FIELD.width / 2 },
    vel: { x: 0, y: 0 },
    lastTouchId: null,
    lastTouchTeam: null,
  };
}

/** O ponto está dentro da abertura da baliza no eixo Y? */
export function insideGoalMouth(y: number): boolean {
  const half = FIELD.goalWidth / 2;
  return Math.abs(y - FIELD.width / 2) <= half;
}

/**
 * Integra a bola por `dt` segundos.
 * Retorna a linha de fundo cruzada, se saiu gol, ou `null`.
 */
export function stepBall(ball: Ball, dt: number): GoalLine | null {
  const r = BALL.radius;

  ball.pos.x += ball.vel.x * dt;
  ball.pos.y += ball.vel.y * dt;

  // Arrasto do rolando.
  const damping = Math.exp(-BALL.drag * dt);
  ball.vel.x *= damping;
  ball.vel.y *= damping;

  const speed = length(ball.vel);
  if (speed > BALL.maxSpeed) {
    const scale = BALL.maxSpeed / speed;
    ball.vel.x *= scale;
    ball.vel.y *= scale;
  } else if (speed < BALL.sleepSpeed) {
    ball.vel.x = 0;
    ball.vel.y = 0;
  }

  // Linhas de fundo: gol ou ricochete.
  if (ball.pos.x < r) {
    if (insideGoalMouth(ball.pos.y)) {
      ball.pos.x = Math.max(ball.pos.x, -FIELD.goalDepth);
      ball.vel.x *= 0.2;
      ball.vel.y *= 0.2;
      return 'left';
    }
    ball.pos.x = r;
    ball.vel.x = Math.abs(ball.vel.x) * BALL.wallRestitution;
  } else if (ball.pos.x > FIELD.length - r) {
    if (insideGoalMouth(ball.pos.y)) {
      ball.pos.x = Math.min(ball.pos.x, FIELD.length + FIELD.goalDepth);
      ball.vel.x *= 0.2;
      ball.vel.y *= 0.2;
      return 'right';
    }
    ball.pos.x = FIELD.length - r;
    ball.vel.x = -Math.abs(ball.vel.x) * BALL.wallRestitution;
  }

  // Laterais: quicam (sem throw-in nesta versão).
  if (ball.pos.y < r) {
    ball.pos.y = r;
    ball.vel.y = Math.abs(ball.vel.y) * BALL.wallRestitution;
  } else if (ball.pos.y > FIELD.width - r) {
    ball.pos.y = FIELD.width - r;
    ball.vel.y = -Math.abs(ball.vel.y) * BALL.wallRestitution;
  }

  return null;
}

export interface Body {
  id: string;
  team: 'home' | 'away';
  pos: Vec2;
  vel: Vec2;
}

/**
 * Colisão jogador x bola — é isso que gera o drible:
 * o jogador empurra a bola na direção em que corre.
 */
export function resolvePlayerBall(player: Body, ball: Ball): boolean {
  const minDist = PLAYER.radius + BALL.radius;
  const dx = ball.pos.x - player.pos.x;
  const dy = ball.pos.y - player.pos.y;
  const dist = Math.hypot(dx, dy);

  if (dist >= minDist || dist < 1e-6) return false;

  const nx = dx / dist;
  const ny = dy / dist;

  ball.pos.x = player.pos.x + nx * minDist;
  ball.pos.y = player.pos.y + ny * minDist;

  const playerSpeed = length(player.vel);
  const carry = Math.max(playerSpeed * 1.08, 2.4);

  ball.vel.x = player.vel.x + nx * carry * 0.55;
  ball.vel.y = player.vel.y + ny * carry * 0.55;

  ball.lastTouchId = player.id;
  ball.lastTouchTeam = player.team;
  return true;
}

/**
 * Separação suave entre jogadores para ninguém atravessar ninguém.
 * Empurra metade para cada lado, preservando o centro de massa.
 */
export function separatePlayers(players: Body[]): void {
  const minDist = PLAYER.radius * 2;

  for (let i = 0; i < players.length; i++) {
    const a = players[i];
    if (!a) continue;
    for (let j = i + 1; j < players.length; j++) {
      const b = players[j];
      if (!b) continue;

      const dx = b.pos.x - a.pos.x;
      const dy = b.pos.y - a.pos.y;
      const dist = Math.hypot(dx, dy);
      if (dist >= minDist) continue;

      if (dist < 1e-6) {
        b.pos.x += 0.01;
        continue;
      }

      const overlap = (minDist - dist) / 2;
      const nx = dx / dist;
      const ny = dy / dist;

      a.pos.x -= nx * overlap;
      a.pos.y -= ny * overlap;
      b.pos.x += nx * overlap;
      b.pos.y += ny * overlap;
    }
  }

  for (const p of players) {
    p.pos.x = clamp(p.pos.x, PLAYER.radius, FIELD.length - PLAYER.radius);
    p.pos.y = clamp(p.pos.y, PLAYER.radius, FIELD.width - PLAYER.radius);
  }
}

export interface Kickable extends Body {
  facing: Vec2;
}

/**
 * Tenta chutar: só funciona se a bola estiver no alcance.
 * Retorna `true` se a bola foi tocada.
 */
export function tryKick(player: Kickable, ball: Ball, power: number = PLAYER.kickPower): boolean {
  if (distance(player.pos, ball.pos) > PLAYER.kickRange + BALL.radius) return false;

  const toBall = normalize({ x: ball.pos.x - player.pos.x, y: ball.pos.y - player.pos.y });
  const facing = length(player.facing) > 0.1 ? normalize(player.facing) : toBall;

  // Mira levemente na bola quando ela não está exatamente à frente.
  const dir = normalize({
    x: facing.x * 0.75 + toBall.x * 0.25,
    y: facing.y * 0.75 + toBall.y * 0.25,
  });

  ball.vel.x = dir.x * power + player.vel.x * 0.35;
  ball.vel.y = dir.y * power + player.vel.y * 0.35;
  ball.lastTouchId = player.id;
  ball.lastTouchTeam = player.team;
  return true;
}
