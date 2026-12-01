import { afterEach, describe, expect, it, vi } from 'vitest';
import { DT } from '../src/game/constants.js';
import { Room, type Client } from '../src/rooms/room.js';
import { RoomManager } from '../src/rooms/roomManager.js';

afterEach(() => vi.useRealTimers());

class FakeClient implements Client {
  messages: unknown[] = [];
  constructor(
    readonly id: string,
    public name: string,
  ) {}
  send(payload: unknown): void {
    this.messages.push(payload);
  }
  last(type: string): any {
    return [...this.messages].reverse().find((m: any) => m?.type === type);
  }
}

function makeRoom(maxPlayers = 4): Room {
  return new Room('ABC123', { name: 'Teste', maxPlayers, matchDuration: 60, scoreLimit: 3 }, 5000);
}

describe('sala', () => {
  it('distribui os jogadores entre os times', () => {
    const room = makeRoom();
    room.join(new FakeClient('p1', 'Um'));
    room.join(new FakeClient('p2', 'Dois'));
    room.join(new FakeClient('p3', 'Três'));

    const sizes = room.teamSizes;
    expect(sizes.home + sizes.away).toBe(3);
    expect(Math.abs(sizes.home - sizes.away)).toBeLessThanOrEqual(1);
  });

  it('recusa entrada quando está cheia', () => {
    const room = makeRoom(2);
    room.join(new FakeClient('p1', 'Um'));
    room.join(new FakeClient('p2', 'Dois'));
    const result = room.join(new FakeClient('p3', 'Três'));
    expect(result.ok).toBe(false);
  });

  it('só começa quando todos estão prontos', () => {
    const room = makeRoom();
    const a = new FakeClient('p1', 'Um');
    const b = new FakeClient('p2', 'Dois');
    room.join(a);
    room.join(b);

    room.setReady('p1', true);
    expect(room.status).toBe('lobby');

    room.setReady('p2', true);
    expect(room.status).toBe('playing');
    expect(room.match?.players.size).toBe(2);
  });

  it('envia snapshots durante a partida', () => {
    const room = makeRoom();
    const a = new FakeClient('p1', 'Um');
    const b = new FakeClient('p2', 'Dois');
    room.join(a);
    room.join(b);
    room.setReady('p1', true);
    room.setReady('p2', true);

    for (let i = 0; i < 30 * 5; i++) room.tick(DT);

    expect(a.last('snapshot')).toBeDefined();
    expect(a.last('snapshot').players).toHaveLength(2);
  });

  it('encerra a partida quando todos saem', () => {
    const room = makeRoom();
    room.join(new FakeClient('p1', 'Um'));
    room.join(new FakeClient('p2', 'Dois'));
    room.setReady('p1', true);
    room.setReady('p2', true);
    expect(room.status).toBe('playing');

    room.leave('p2');
    expect(room.match?.phase).toBe('fullTime');
  });

  it('volta ao lobby depois do fim da partida', () => {
    const room = makeRoom();
    room.join(new FakeClient('p1', 'Um'));
    room.join(new FakeClient('p2', 'Dois'));
    room.setReady('p1', true);
    room.setReady('p2', true);
    room.leave('p2');

    for (let i = 0; i < 30 * 14; i++) room.tick(DT);
    expect(room.status).toBe('lobby');
    expect(room.match).toBeNull();
  });

  it('atualiza o nome na partida quando o jogador reconecta', () => {
    const room = makeRoom();
    room.join(new FakeClient('p1', 'Um'));
    room.join(new FakeClient('p2', 'Dois'));
    room.setReady('p1', true);
    room.setReady('p2', true);

    const renomeado = new FakeClient('p1', 'Kaio');
    const result = room.reconnect('p1', renomeado);
    expect(result.ok).toBe(true);

    for (let i = 0; i < 15; i++) room.tick(DT);
    const snapshot = renomeado.last('snapshot');
    expect(snapshot.players.find((p: any) => p.id === 'p1').name).toBe('Kaio');
  });
});

describe('gerenciador de salas', () => {
  it('cria salas com códigos únicos', () => {
    const manager = new RoomManager({ name: 'X', maxPlayers: 6, matchDuration: 60, scoreLimit: 3 });
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const room = manager.create();
      expect(room).not.toBeNull();
      ids.add(room!.id);
    }
    expect(ids.size).toBe(20);
    expect(manager.list()).toHaveLength(0);
  });

  it('respeita o limite de salas', () => {
    const manager = new RoomManager({ name: 'X', maxPlayers: 6, matchDuration: 60, scoreLimit: 3 }, 2);
    manager.create();
    manager.create();
    expect(manager.create()).toBeNull();
  });

  it('busca partida com quatro jogadores e sorteia personagens únicos', () => {
    vi.useFakeTimers();
    const manager = new RoomManager({ name: 'X', maxPlayers: 6, matchDuration: 60, scoreLimit: 3 });
    const room = manager.findMatch();
    expect(room).not.toBeNull();
    expect(room!.options.matchmaking).toBe(true);
    for (let i = 0; i < 4; i++) room!.join(new FakeClient(`p${i}`, `Jogador ${i}`));

    expect(room!.options.maxPlayers).toBe(4);
    expect(room!.teamSizes).toEqual({ home: 2, away: 2 });
    expect(new Set([...room!.players.values()].map((p) => p.character)).size).toBe(4);
    expect(room!.status).toBe('lobby');
    vi.advanceTimersByTime(10_000);
    expect(room!.status).toBe('playing');
  });
});
