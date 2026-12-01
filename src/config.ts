import process from 'node:process';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

export const config = {
  port: intEnv('PORT', 8080),
  host: process.env.HOST ?? '0.0.0.0',
  maxRooms: intEnv('MAX_ROOMS', 200),
  maxPlayersPerRoom: intEnv('MAX_PLAYERS_PER_ROOM', 12),
  maxMessagesPerSecond: intEnv('MAX_MESSAGES_PER_SECOND', 90),
  matchDuration: intEnv('MATCH_DURATION_SECONDS', 300),
  scoreLimit: intEnv('SCORE_LIMIT', 5),
  reconnectGraceSeconds: intEnv('RECONNECT_GRACE_SECONDS', 60),
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  accountFile: process.env.ACCOUNT_FILE ?? './data/accounts.json',
  logLevel: (process.env.LOG_LEVEL ?? 'info') as 'debug' | 'info' | 'warn' | 'error',
  nodeEnv: process.env.NODE_ENV ?? 'development',
} as const;

export type Config = typeof config;
