# Futebol Online — servidor multiplayer

[![CI](https://github.com/dernivalgeraldo019-cyber/futebol-online-server/actions/workflows/ci.yml/badge.svg)](https://github.com/dernivalgeraldo019-cyber/futebol-online-server/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)

Servidor **autoritativo** para um jogo de futebol online. Node.js + TypeScript + WebSocket puro (`ws`), sem banco de dados: tudo em memória, salas isoladas, 30 ticks por segundo. O jogo 3D enviado (`oi_estadio.html`) está hospedado como a página principal.

Feito para hospedar o seu jogo web agora e, na próxima etapa, plugar o cliente 3D no servidor para jogar com os amigos sem reescrever a parte chata de rede.

![Boneco 3D rodando online](docs/boneco-3d.png)

## O que já vem pronto

- **Lobby com código de sala** (6 caracteres), troca de time e botão de pronto. A partida começa sozinha quando todos estão prontos.
- **Simulação autoritativa** a 30 Hz: posição, velocidade, stamina e placar são calculados no servidor. O cliente só manda intenção.
- **Física de bola**: arrasto, quique nas laterais e nas linhas de fundo, gol só dentro da baliza de 7,32 m.
- **Drible por colisão**: o jogador empurra a bola quando corre em cima dela, sem precisar de botão.
- **Chute** com alcance e cooldown, respeitando a direção em que o jogador está olhando.
- **Regras completas**: contagem inicial, comemoração de gol, reinício pelo time que levou, intervalo na metade do tempo, fim por tempo ou por limite de gols.
- **Reconexão**: token salvo no cliente devolve o jogador para a mesma partida em até 60 s (internet caiu, celular trocou de rede, etc.).
- **Proteções**: validação de todas as mensagens com Zod, rate limit por conexão, limite de 8 KB por pacote, normalização de vetores e sanitização de nomes.
- **Observabilidade**: `GET /health`, `GET /metrics` (Prometheus) e `GET /api/rooms`.
- **Playground web** embutido, com controles de teclado e joystick virtual para testar no celular.
- **Jogo 3D Boneco 3D** servido em `/`, preservando estádio, torcida, goleiros, animações, placar e controles do arquivo enviado.
- **Aplicativo Android** em `android/`: WebView fullscreen em modo paisagem, com workflow que gera o APK automaticamente.
- **Docker**, `docker-compose`, **CI no GitHub Actions** e **35 testes** (física, regras, lobby e matchmaking) + smoke test end-to-end com dois bots.

## Rodando na sua máquina

```bash
npm install
npm run dev
```

Abra <http://localhost:8080> — o Boneco 3D já está servido pelo próprio servidor. O playground técnico da rede fica em <http://localhost:8080/server.html>.

No modo online, o botão **Buscar partida** coloca o jogador em uma fila automática. Cada partida aceita até 10 jogadores, divididos de forma equilibrada em dois times de no máximo 5. A partida inicia imediatamente quando lota ou após 8 segundos com pelo menos 2 jogadores; assim, dois jogadores ficam automaticamente um em cada lado.

O APK é gerado pelo workflow **Android APK** do GitHub Actions e aparece em **Actions → Android APK → Artifacts** como `boneco-3d-debug-apk`.

Sem modo dev:

```bash
npm run build
npm start
```

## Testes

```bash
npm test                 # 35 testes: física, regras de partida, lobby e matchmaking
npm run typecheck        # TypeScript estrito
npm run build && npm run smoke   # sobe o servidor de verdade e joga com 2 bots
```

## Como o jogo funciona

Campo de 105 × 68 m, com o eixo X da baliza da casa (0) até a dos visitantes (105). Time da casa ataca para a direita.

| Parâmetro | Valor |
| --- | --- |
| Tick da simulação | 30 Hz |
| Snapshots para o cliente | 15 Hz |
| Velocidade do jogador | 6,2 m/s (9,4 m/s no sprint) |
| Stamina | 100, gasta 26/s no sprint, recupera 16/s |
| Raio do jogador / da bola | 0,36 m / 0,11 m |
| Chute | alcance 1,8 m, impulso 19 m/s, cooldown 0,28 s |
| Duração padrão | 5 min (dois tempos de 2,5 min) |
| Limite de gols | 5 |

Fases da partida: `kickoff` (3 s de contagem) → `playing` → `goal` (4 s de comemoração) → `halfTime` (10 s) → `fullTime`.

## Estrutura

```
src/
├── index.ts              # HTTP + WebSocket, /health, /metrics, arquivos estáticos
├── config.ts             # variáveis de ambiente
├── logger.ts
├── game/
│   ├── constants.ts      # campo, física, velocidades
│   ├── vec2.ts           # matemática vetorial
│   ├── physics.ts        # bola, colisões, chute (funções puras e testáveis)
│   └── match.ts          # máquina de estados da partida
├── net/
│   ├── protocol.ts       # schemas Zod das mensagens
│   └── wsServer.ts       # conexões, handshake, reconexão, roteamento
├── rooms/
│   ├── room.ts           # lobby, times, snapshots
│   └── roomManager.ts    # loop global de tick e ciclo de vida das salas
└── utils/id.ts           # ids, tokens e códigos de sala
public/index.html         # jogo 3D Boneco 3D enviado pelo usuário
public/server.html        # playground técnico do servidor
public/manus-routes.json  # rotas das páginas hospedadas
android/                   # wrapper Android e build do APK
docs/                     # protocolo, deploy e integração
test/                     # vitest
scripts/smoke.ts          # teste end-to-end com bots
```

O loop é único para todas as salas (`RoomManager.start`), o que evita milhares de `setInterval` e mantém o `dt` consistente.

## Ligando o seu jogo

O protocolo é JSON puro e está documentado em [docs/protocolo.md](docs/protocolo.md). Exemplos prontos de Unity (C#), Godot 4 (GDScript) e JavaScript, além de dicas de interpolação e predição, estão em [docs/integracao.md](docs/integracao.md).

Para entrar na fila automática pelo WebSocket:

```js
ws.send(JSON.stringify({ type: 'hello', name: 'Kaio' }));          // recebe token
ws.send(JSON.stringify({ type: 'findMatch' }));                    // entra na fila; o servidor escolhe o time
ws.send(JSON.stringify({ type: 'input', seq: ++seq, move: { x: 1, y: 0 }, sprint: true, kick: false }));
// desenhe o que chegar em "snapshot"
```

## Colocando online

```bash
docker compose up -d --build
```

Para domínio com HTTPS/WSS (obrigatório para navegador e apps mobile), Render, Railway, Fly.io e VPS com nginx, veja [docs/deploy.md](docs/deploy.md).

## Roadmap

Ideias para a próxima versão — qualquer uma cabe bem como próximo passo:

- [ ] Bots/IA para completar times vazios
- [ ] Troca de lado no segundo tempo (hoje o time fica na mesma metade)
- [ ] Laterais e escanteios em vez de quique nas linhas
- [ ] Goleiro com área e mãos
- [ ] Matchmaking público (entrar na sala com mais gente)
- [ ] Ranking e estatísticas (exige banco: Postgres/Redis)
- [ ] Chat de texto no lobby
- [ ] Espectadores

## Licença

MIT — use, modifique e publique à vontade.
