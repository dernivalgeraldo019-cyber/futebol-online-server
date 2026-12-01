# Protocolo do servidor

WebSocket em `ws://HOST:PORTA/ws` (ou `wss://` atrás de HTTPS). Todas as mensagens são JSON com um campo `type`. O cliente nunca envia posição: só intenção. Quem manda no estado do jogo é o servidor.

## Frequências

| Coisa | Valor |
| --- | --- |
| Simulação (tick) | 30 Hz (fixo) |
| Snapshots enviados | 15 Hz |
| Envio de input pelo cliente | 20 Hz é o suficiente |

## Sequência de conexão

```
cliente                                   servidor
  | ---------- hello (name, token?) --------> |
  | <-------- welcome (playerId, token) ----- |
  | ---------- createRoom / joinRoom -------> |
  | <-------- joined + room ----------------- |
  | ---------- ready: true -----------------> |
  | <-------- matchStart -------------------- |
  | ---------- input (20 Hz) ---------------> |
  | <-------- snapshot (15 Hz) -------------- |
  | <-------- event (gol, intervalo...) ----- |
```

O `token` recebido no `welcome` deve ser guardado pelo cliente. Se a conexão cair, reconecte e envie `hello` com o mesmo token dentro de 60 segundos para voltar à mesma partida, na mesma posição e com o mesmo placar.

## Cliente → servidor

### `hello`
```json
{ "type": "hello", "name": "Kaio", "token": "opcional-na-reconexao" }
```

### `createRoom`
```json
{
  "type": "createRoom",
  "name": "Pelada do Kaio",
  "maxPlayers": 8,
  "matchDuration": 300,
  "scoreLimit": 5
}
```
`maxPlayers`: 2–22 · `matchDuration`: 60–1800 s · `scoreLimit`: 1–20. Todos opcionais (o servidor aplica os padrões).

### `joinRoom`
```json
{ "type": "joinRoom", "roomId": "ABC123" }
```

### `leaveRoom`
```json
{ "type": "leaveRoom" }
```

### `setTeam` (só no lobby)
```json
{ "type": "setTeam", "team": "home" }
```

### `ready` (só no lobby)
```json
{ "type": "ready", "ready": true }
```
A partida começa sozinha quando **todos** os conectados estão prontos, existe pelo menos 1 jogador em cada time e há 2 jogadores no total.

### `input`
```json
{
  "type": "input",
  "seq": 142,
  "move": { "x": 0.71, "y": -0.71 },
  "sprint": true,
  "kick": false
}
```

- `move`: vetor normalizado (−1 a 1). O servidor corta qualquer valor maior que 1.
- `sprint`: gasta stamina (26/s) e recupera 16/s parado ou correndo normal.
- `kick`: ação de um tick. Respeita alcance de 1,8 m e cooldown de 0,28 s.
- `seq`: contador crescente. Pacotes com `seq` menor que o último processado são descartados.

### `ping`
```json
{ "type": "ping", "t": 1717171717 }
```

## Servidor → cliente

### `welcome`
```json
{
  "type": "welcome",
  "playerId": "p_9f2a...",
  "token": "6Vd...",
  "serverTime": 1764000000000,
  "tickRate": 30,
  "snapshotRate": 15
}
```

### `joined`
```json
{
  "type": "joined",
  "roomId": "ABC123",
  "name": "Pelada do Kaio",
  "you": { "id": "p_9f2a...", "name": "Kaio", "team": "home" }
}
```

### `room` (lobby, enviado a cada mudança)
```json
{
  "type": "room",
  "roomId": "ABC123",
  "name": "Pelada do Kaio",
  "status": "lobby",
  "settings": { "maxPlayers": 8, "matchDuration": 300, "scoreLimit": 5 },
  "teams": { "home": 2, "away": 2 },
  "canStart": false,
  "players": [
    { "id": "p_1", "name": "Kaio", "team": "home", "ready": true, "connected": true, "number": 1 }
  ]
}
```

### `matchStart`
```json
{ "type": "matchStart", "roomId": "ABC123", "duration": 300, "scoreLimit": 5 }
```

### `snapshot` (15 por segundo)
```json
{
  "type": "snapshot",
  "roomId": "ABC123",
  "tick": 1840,
  "phase": "playing",
  "clock": 61.2,
  "timeLeft": 238.8,
  "score": { "home": 1, "away": 0 },
  "ball": { "x": 52.4, "y": 33.9, "vx": 0, "vy": 0 },
  "players": [
    {
      "id": "p_1",
      "name": "Kaio",
      "team": "home",
      "number": 7,
      "x": 51.2,
      "y": 34.4,
      "vx": 0.4,
      "vy": -0.1,
      "fx": 1,
      "fy": 0,
      "stamina": 87,
      "seq": 1840
    }
  ]
}
```

`phase`: `kickoff` | `playing` | `goal` | `halfTime` | `fullTime`.

### `event`
```json
{
  "type": "event",
  "roomId": "ABC123",
  "event": {
    "type": "goal",
    "team": "home",
    "scorerId": "p_1",
    "scorerName": "Kaio",
    "score": { "home": 1, "away": 0 },
    "ownGoal": false
  }
}
```

Tipos de evento: `kickoff`, `goal`, `kick`, `halfTime`, `fullTime`.

### `matchEnded`
```json
{ "type": "matchEnded", "roomId": "ABC123" }
```
Chega 12 segundos depois do apito final — a sala volta ao lobby e todos ficam "não prontos".

### `error`
```json
{ "type": "error", "code": "room_not_found", "message": "Sala não encontrada." }
```

Códigos: `invalid_message`, `not_authenticated`, `already_in_room`, `room_not_found`, `join_failed`, `server_full`, `rate_limited`, `internal_error`.

## HTTP

| Rota | Descrição |
| --- | --- |
| `GET /health` | status, uptime, salas e jogadores |
| `GET /api/rooms` | lista pública de salas |
| `GET /metrics` | métricas em formato Prometheus |
| `GET /` | aplicativo web do jogo 3D e modo online único |

## Limites de proteção

- Máximo de 8 KB por mensagem WebSocket.
- 90 mensagens por segundo por conexão (token bucket); acima disso a mensagem é recusada com `rate_limited`.
- Vetores de movimento são normalizados, nomes são sanitizados e limitados a 20 caracteres.
- Nenhum cliente consegue definir posição, velocidade ou placar.
