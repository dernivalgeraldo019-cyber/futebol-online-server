/**
 * Constantes do jogo.
 *
 * Unidades: metros e segundos.
 * O campo segue as medidas oficiais da FIFA (105 x 68 m) e o eixo X vai
 * da linha de fundo do mandante (0) até a do visitante (105).
 */

export const FIELD = {
  /** Comprimento (eixo X) em metros. */
  length: 105,
  /** Largura (eixo Y) em metros. */
  width: 68,
  /** Largura da baliza (7,32 m). */
  goalWidth: 7.32,
  /** Profundidade da rede, só para prender a bola depois do gol. */
  goalDepth: 2.2,
  /** Raio da grande área (16,5 m) — usado apenas para desenho no cliente. */
  penaltyAreaDepth: 16.5,
  penaltyAreaWidth: 40.32,
  penaltySpot: 11,
  centerCircle: 9.15,
} as const;

export const BALL = {
  radius: 0.11,
  /** Coeficiente de arrasto: v(t) = v0 * e^(-drag * t). */
  drag: 0.9,
  maxSpeed: 40,
  wallRestitution: 0.62,
  /** Abaixo disso a bola "para". */
  sleepSpeed: 0.08,
} as const;

export const PLAYER = {
  radius: 0.36,
  /** Velocidade sem sprint (m/s). */
  speed: 6.2,
  sprintSpeed: 9.4,
  /** Quanto mais alto, mais "responsivo" o jogador (0-30). */
  acceleration: 14,
  staminaMax: 100,
  sprintDrain: 26,
  staminaRegen: 16,
  /** Distância máxima para chutar (m). */
  kickRange: 1.8,
  /** Impulso aplicado na bola ao chutar (m/s). */
  kickPower: 19,
  kickCooldown: 0.28,
} as const;

export const MATCH = {
  /** Contagem antes do apito inicial. */
  kickoffDelay: 3,
  /** Tempo de comemoração depois do gol. */
  goalCelebration: 4,
  /** Intervalo entre os tempos. */
  halfTime: 10,
  /** Tempo mínimo para iniciar com os jogadores prontos. */
  minPlayers: 2,
} as const;

/** Frequência de simulação autoritativa (Hz). */
export const TICK_HZ = 30;
export const DT = 1 / TICK_HZ;

/** Frequência de envio de snapshots para os clientes (Hz). */
export const SNAPSHOT_HZ = 15;

/** Máximo de jogadores por time. */
export const MAX_PLAYERS_PER_TEAM = 11;
