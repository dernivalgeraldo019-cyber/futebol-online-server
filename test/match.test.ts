import { describe, expect, it } from 'vitest';
import { DT, FIELD, PLAYER } from '../src/game/constants.js';
import { Match } from '../src/game/match.js';

function advance(match: Match, seconds: number): void {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) match.update(DT);
}

function makeMatch(duration = 300, scoreLimit = 5): Match {
  const match = new Match(duration, scoreLimit);
  match.addPlayer('home1', 'Casa', 'home');
  match.addPlayer('away1', 'Visitante', 'away');
  return match;
}

describe('fluxo da partida', () => {
  it('começa na contagem e vai para jogo', () => {
    const match = makeMatch();
    expect(match.phase).toBe('kickoff');
    advance(match, 3.1);
    expect(match.phase).toBe('playing');
  });

  it('jogadores começam em metades opostas do campo', () => {
    const match = makeMatch();
    const home = match.players.get('home1')!;
    const away = match.players.get('away1')!;
    expect(home.pos.x).toBeLessThan(FIELD.length / 2);
    expect(away.pos.x).toBeGreaterThan(FIELD.length / 2);
  });

  it('respeita o limite de velocidade mesmo com input malicioso', () => {
    const match = makeMatch();
    advance(match, 3.1);
    const player = match.players.get('home1')!;
    match.setInput('home1', { move: { x: 50, y: 0 }, sprint: true, seq: 1 });
    advance(match, 1);
    expect(Math.hypot(player.vel.x, player.vel.y)).toBeLessThanOrEqual(PLAYER.sprintSpeed + 0.5);
  });

  it('ignora pacotes de input fora de ordem', () => {
    const match = makeMatch();
    advance(match, 3.1);
    const player = match.players.get('home1')!;
    match.setInput('home1', { move: { x: 1, y: 0 }, seq: 10 });
    advance(match, 0.2);
    const x1 = player.pos.x;
    match.setInput('home1', { move: { x: -1, y: 0 }, seq: 5 });
    advance(match, 0.2);
    expect(player.pos.x).toBeGreaterThanOrEqual(x1);
  });

  it('consome stamina no sprint e recupera depois', () => {
    const match = makeMatch();
    advance(match, 3.1);
    const player = match.players.get('home1')!;
    match.setInput('home1', { move: { x: 1, y: 0 }, sprint: true, seq: 1 });
    advance(match, 2);
    const afterSprint = player.stamina;
    expect(afterSprint).toBeLessThan(100);

    match.setInput('home1', { move: { x: 0, y: 0 }, sprint: false, seq: 2 });
    advance(match, 2);
    expect(player.stamina).toBeGreaterThan(afterSprint);
  });
});

describe('gols', () => {
  it('marca gol quando a bola cruza a baliza direita', () => {
    const match = makeMatch();
    advance(match, 3.1);
    match.ball.pos = { x: FIELD.length - 0.5, y: FIELD.width / 2 };
    match.ball.vel = { x: 25, y: 0 };
    match.ball.lastTouchId = 'home1';
    match.ball.lastTouchTeam = 'home';

    match.update(DT);

    expect(match.score.home).toBe(1);
    expect(match.phase).toBe('goal');

    const events = match.drainEvents();
    const goal = events.find((e) => e.type === 'goal');
    expect(goal).toBeDefined();
    if (goal?.type === 'goal') {
      expect(goal.scorerId).toBe('home1');
      expect(goal.ownGoal).toBe(false);
    }
  });

  it('gol contra não credita o autor', () => {
    const match = makeMatch();
    advance(match, 3.1);
    match.ball.pos = { x: 0.5, y: FIELD.width / 2 };
    match.ball.vel = { x: -25, y: 0 };
    match.ball.lastTouchId = 'home1';
    match.ball.lastTouchTeam = 'home';

    match.update(DT);

    expect(match.score.away).toBe(1);
    const goal = match.drainEvents().find((e) => e.type === 'goal');
    if (goal?.type === 'goal') {
      expect(goal.ownGoal).toBe(true);
      expect(goal.scorerId).toBeNull();
    }
  });

  it('recoloca a bola no centro e reinicia o jogo depois da comemoração', () => {
    const match = makeMatch();
    advance(match, 3.1);
    match.ball.pos = { x: FIELD.length - 0.5, y: FIELD.width / 2 };
    match.ball.vel = { x: 25, y: 0 };
    match.update(DT);

    advance(match, 4.1);
    expect(match.phase).toBe('kickoff');
    expect(match.ball.pos.x).toBeCloseTo(FIELD.length / 2, 3);
    expect(match.ball.pos.y).toBeCloseTo(FIELD.width / 2, 3);
  });

  it('encerra ao atingir o limite de gols', () => {
    const match = makeMatch(300, 1);
    advance(match, 3.1);
    match.ball.pos = { x: FIELD.length - 0.5, y: FIELD.width / 2 };
    match.ball.vel = { x: 25, y: 0 };
    match.update(DT);

    expect(match.phase).toBe('fullTime');
    const end = match.drainEvents().find((e) => e.type === 'fullTime');
    if (end?.type === 'fullTime') {
      expect(end.reason).toBe('scoreLimit');
      expect(end.winner).toBe('home');
    }
  });
});

describe('tempo', () => {
  it('vai para o intervalo na metade do tempo', () => {
    const match = makeMatch(10);
    // 3s de contagem inicial + 5,2s de jogo (metade de 10s).
    advance(match, 3.1 + 5.2);
    expect(match.phase).toBe('halfTime');

    advance(match, 10.1);
    expect(match.phase).toBe('kickoff');

    advance(match, 3.1);
    expect(match.phase).toBe('playing');
  });

  it('encerra no tempo regulamentar', () => {
    const match = makeMatch(10);
    advance(match, 40);
    expect(match.phase).toBe('fullTime');
    expect(match.score).toEqual({ home: 0, away: 0 });

    const end = match.drainEvents().find((e) => e.type === 'fullTime');
    if (end?.type === 'fullTime') expect(end.winner).toBe('draw');
  });

  it('pode ser encerrada por abandono', () => {
    const match = makeMatch();
    advance(match, 3.1);
    match.abandon();
    expect(match.phase).toBe('fullTime');
    const end = match.drainEvents().find((e) => e.type === 'fullTime');
    if (end?.type === 'fullTime') expect(end.reason).toBe('abandoned');
  });
});
