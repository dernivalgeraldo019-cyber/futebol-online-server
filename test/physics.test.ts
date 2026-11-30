import { describe, expect, it } from 'vitest';
import { BALL, FIELD, PLAYER } from '../src/game/constants.js';
import {
  createBall,
  insideGoalMouth,
  resolvePlayerBall,
  stepBall,
  tryKick,
} from '../src/game/physics.js';

const DT = 1 / 30;

describe('bola', () => {
  it('anda na direção da velocidade', () => {
    const ball = createBall();
    ball.vel = { x: 10, y: 0 };
    stepBall(ball, DT);
    expect(ball.pos.x).toBeCloseTo(FIELD.length / 2 + 10 * DT, 1);
    expect(ball.pos.y).toBeCloseTo(FIELD.width / 2, 5);
  });

  it('perde velocidade com o arrasto', () => {
    const ball = createBall();
    ball.vel = { x: 12, y: 0 };
    for (let i = 0; i < 30; i++) stepBall(ball, DT);
    expect(ball.vel.x).toBeGreaterThan(3);
    expect(ball.vel.x).toBeLessThan(6);
  });

  it('para quando a velocidade é desprezível', () => {
    const ball = createBall();
    ball.vel = { x: 0.05, y: 0.05 };
    stepBall(ball, DT);
    expect(ball.vel).toEqual({ x: 0, y: 0 });
  });

  it('quica nas laterais', () => {
    const ball = createBall();
    ball.pos = { x: 50, y: 0.05 };
    ball.vel = { x: 0, y: -8 };
    stepBall(ball, DT);
    expect(ball.pos.y).toBeGreaterThanOrEqual(BALL.radius - 1e-9);
    expect(ball.vel.y).toBeGreaterThan(0);
  });

  it('quica na linha de fundo fora da baliza', () => {
    const ball = createBall();
    ball.pos = { x: 1, y: 5 };
    ball.vel = { x: -20, y: 0 };
    let goal = null;
    for (let i = 0; i < 4; i++) goal = stepBall(ball, DT);
    expect(goal).toBeNull();
    expect(ball.pos.x).toBeGreaterThanOrEqual(BALL.radius - 1e-9);
    expect(ball.vel.x).toBeGreaterThan(0);
  });

  it('detecta gol na baliza da direita', () => {
    const ball = createBall();
    ball.pos = { x: FIELD.length - 0.5, y: FIELD.width / 2 };
    ball.vel = { x: 25, y: 0 };
    expect(stepBall(ball, DT)).toBe('right');
  });

  it('detecta gol na baliza da esquerda', () => {
    const ball = createBall();
    ball.pos = { x: 0.5, y: FIELD.width / 2 };
    ball.vel = { x: -25, y: 0 };
    expect(stepBall(ball, DT)).toBe('left');
  });

  it('não é gol quando passa fora da abertura', () => {
    expect(insideGoalMouth(FIELD.width / 2)).toBe(true);
    expect(insideGoalMouth(FIELD.width / 2 + FIELD.goalWidth / 2 + 0.5)).toBe(false);

    const ball = createBall();
    ball.pos = { x: 0.5, y: 5 };
    ball.vel = { x: -25, y: 0 };
    expect(stepBall(ball, DT)).toBeNull();
  });
});

describe('colisão jogador x bola', () => {
  it('empurra a bola quando o jogador a alcança (drible)', () => {
    const ball = createBall();
    ball.pos = { x: 50, y: 34 };
    const player = {
      id: 'p1',
      team: 'home' as const,
      pos: { x: 50 - PLAYER.radius - BALL.radius + 0.05, y: 34 },
      vel: { x: 4, y: 0 },
    };

    const touched = resolvePlayerBall(player, ball);
    expect(touched).toBe(true);
    expect(ball.vel.x).toBeGreaterThan(3);
    expect(ball.lastTouchId).toBe('p1');
  });

  it('não mexe na bola quando o jogador está longe', () => {
    const ball = createBall();
    const player = {
      id: 'p1',
      team: 'home' as const,
      pos: { x: 10, y: 10 },
      vel: { x: 4, y: 0 },
    };
    expect(resolvePlayerBall(player, ball)).toBe(false);
    expect(ball.vel).toEqual({ x: 0, y: 0 });
  });
});

describe('chute', () => {
  const makePlayer = (x: number, y: number) => ({
    id: 'p1',
    team: 'home' as const,
    pos: { x, y },
    vel: { x: 0, y: 0 },
    facing: { x: 1, y: 0 },
  });

  it('chuta quando a bola está no alcance', () => {
    const ball = createBall();
    ball.pos = { x: 50.5, y: 34 };
    const player = makePlayer(49.5, 34);

    expect(tryKick(player, ball)).toBe(true);
    expect(ball.vel.x).toBeGreaterThan(PLAYER.kickPower * 0.6);
    expect(ball.lastTouchTeam).toBe('home');
  });

  it('não chuta quando a bola está longe', () => {
    const ball = createBall();
    ball.pos = { x: 60, y: 34 };
    const player = makePlayer(50, 34);
    expect(tryKick(player, ball)).toBe(false);
    expect(ball.vel).toEqual({ x: 0, y: 0 });
  });

  it('respeita a direção em que o jogador olha', () => {
    const ball = createBall();
    ball.pos = { x: 50.2, y: 34 };
    const player = makePlayer(50, 33.4);
    player.facing = { x: 0, y: 1 };
    tryKick(player, ball);
    expect(ball.vel.y).toBeGreaterThan(ball.vel.x);
  });
});
