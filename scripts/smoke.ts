/**
 * Teste de fumaça end-to-end:
 * sobe o servidor compilado, conecta dois bots, cria sala, inicia partida
 * e confere se os snapshots chegam.
 *
 * Uso: npm run build && npm run smoke
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

const PORT = Number(process.env.SMOKE_PORT ?? 8099);
const BASE = `http://127.0.0.1:${PORT}`;

class Bot {
  ws!: WebSocket;
  inbox: any[] = [];
  seq = 0;

  constructor(readonly name: string) {}

  async connect(): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    this.ws.on('message', (data) => {
      try {
        this.inbox.push(JSON.parse(data.toString()));
      } catch {
        /* ignora */
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  last(type: string): any {
    return [...this.inbox].reverse().find((m) => m?.type === type);
  }

  count(type: string): number {
    return this.inbox.filter((m) => m?.type === type).length;
  }

  waitFor(type: string, timeoutMs = 6000): Promise<any> {
    return new Promise((resolve, reject) => {
      const existing = this.last(type);
      if (existing) return resolve(existing);

      const timer = setTimeout(() => {
        this.ws.off('message', handler);
        reject(new Error(`timeout esperando "${type}" (${this.name})`));
      }, timeoutMs);

      const handler = (): void => {
        const found = this.last(type);
        if (found) {
          clearTimeout(timer);
          this.ws.off('message', handler);
          resolve(found);
        }
      };
      this.ws.on('message', handler);
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function waitForHealth(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      /* servidor ainda subindo */
    }
    await sleep(250);
  }
  throw new Error('servidor não respondeu em /health');
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`FALHOU: ${message}`);
}

async function main(): Promise<void> {
  console.log(`[smoke] subindo servidor na porta ${PORT}...`);
  const server = spawn('node', ['dist/index.js'], {
    env: { ...process.env, PORT: String(PORT), LOG_LEVEL: 'warn' },
    stdio: 'inherit',
  });

  const shutdown = (): void => {
    if (!server.killed) server.kill('SIGTERM');
  };
  process.on('exit', shutdown);

  try {
    await waitForHealth();
    console.log('[smoke] servidor ok');

    const health = (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
    assert(health.status === 'ok', 'health deve retornar status ok');

    const host = new Bot('Casa');
    const guest = new Bot('Visitante');

    await host.connect();
    host.send({ type: 'hello', name: 'Casa' });
    const hostWelcome = await host.waitFor('welcome');
    assert(typeof hostWelcome.token === 'string', 'welcome deve trazer token de reconexão');

    host.send({ type: 'createRoom', name: 'Smoke Test', maxPlayers: 4, matchDuration: 120, scoreLimit: 5 });
    const joined = await host.waitFor('joined');
    const roomId = joined.roomId as string;
    assert(roomId.length >= 4, 'sala deve ter código');
    console.log(`[smoke] sala criada: ${roomId}`);

    await guest.connect();
    guest.send({ type: 'hello', name: 'Visitante' });
    await guest.waitFor('welcome');
    guest.send({ type: 'joinRoom', roomId });
    await guest.waitFor('joined');

    host.send({ type: 'ready', ready: true });
    guest.send({ type: 'ready', ready: true });

    const start = await host.waitFor('matchStart');
    console.log(`[smoke] partida iniciada (duração ${start.duration}s)`);

    // 4 segundos de "jogo": os bots correm em direção à bola.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const snap = host.last('snapshot');
      const ball = snap?.ball ?? { x: 52.5, y: 34 };
      for (const bot of [host, guest]) {
        const me = snap?.players?.find((p: any) => p.id === bot.inbox.find((m) => m.type === 'welcome')?.playerId);
        const dx = ball.x - (me?.x ?? 52);
        const dy = ball.y - (me?.y ?? 34);
        const len = Math.hypot(dx, dy) || 1;
        bot.send({
          type: 'input',
          seq: ++bot.seq,
          move: { x: dx / len, y: dy / len },
          sprint: true,
          kick: len < 2,
        });
      }
      await sleep(50);
    }

    const snapshots = host.count('snapshot');
    const lastSnap = host.last('snapshot');
    assert(snapshots > 20, `esperava vários snapshots, recebi ${snapshots}`);
    assert(lastSnap.players.length === 2, 'snapshot deve conter os dois jogadores');
    assert(typeof lastSnap.timeLeft === 'number', 'snapshot deve trazer tempo restante');

    console.log(`[smoke] ${snapshots} snapshots recebidos, fase atual: ${lastSnap.phase}`);
    console.log(`[smoke] placar: ${lastSnap.score.home} x ${lastSnap.score.away}`);

    host.close();
    guest.close();
    await sleep(300);

    console.log('[smoke] OK — servidor, salas, partida e rede funcionando');
  } finally {
    shutdown();
    await sleep(500);
  }
}

main().catch((error) => {
  console.error('[smoke] erro:', error);
  process.exit(1);
});
