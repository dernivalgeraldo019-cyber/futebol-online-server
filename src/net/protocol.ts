import { z } from 'zod';

/**
 * Protocolo JSON sobre WebSocket.
 * Toda mensagem do cliente passa por aqui antes de tocar no estado do jogo.
 */

const finite = z.number().refine(Number.isFinite, { message: 'número inválido' });

export const Vec2Schema = z.object({ x: finite, y: finite });

export const PlayerActionSchema = z.enum([
  'kick',
  'pass',
  'highPass',
  'lowPass',
  'juggle',
  'flip',
  'call',
]);

export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    name: z.string().max(40).optional(),
    token: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal('createRoom'),
    name: z.string().max(40).optional(),
    maxPlayers: z.number().int().min(2).max(22).optional(),
    matchDuration: z.number().int().min(60).max(1800).optional(),
    scoreLimit: z.number().int().min(1).max(20).optional(),
  }),
  z.object({ type: z.literal('findMatch') }),
  z.object({ type: z.literal('joinRoom'), roomId: z.string().min(1).max(12) }),
  z.object({ type: z.literal('leaveRoom') }),
  z.object({ type: z.literal('setTeam'), team: z.enum(['home', 'away']) }),
  z.object({ type: z.literal('ready'), ready: z.boolean() }),
  z.object({
    type: z.literal('input'),
    seq: z.number().int().min(0).max(1_000_000_000).optional(),
    move: Vec2Schema.optional(),
    sprint: z.boolean().optional(),
    protect: z.boolean().optional(),
    kick: z.boolean().optional(),
    action: PlayerActionSchema.optional(),
  }),
  z.object({ type: z.literal('ping'), t: finite.optional() }),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export interface WelcomeMessage {
  type: 'welcome';
  playerId: string;
  token: string;
  serverTime: number;
  tickRate: number;
  snapshotRate: number;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export interface PongMessage {
  type: 'pong';
  t?: number;
  serverTime: number;
}

export interface LobbyRoomInfo {
  id: string;
  name: string;
  players: number;
  maxPlayers: number;
  status: 'lobby' | 'playing' | 'finished';
}

export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = ClientMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}
