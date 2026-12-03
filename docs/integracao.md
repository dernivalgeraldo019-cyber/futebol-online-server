# Ligando o seu jogo ao servidor

O servidor fala JSON por WebSocket, então qualquer engine consegue conversar com ele. A regra de ouro: **o cliente manda intenção e desenha o que o servidor diz**. Nada de mover o jogador localmente e depois "corrigir".

## 1. Web / JavaScript

```js
const ws = new WebSocket('wss://seu-servidor.com/ws');

ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', name: 'Kaio' }));

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === 'welcome') {
    token = msg.token;                 // guarde para reconectar
    ws.send(JSON.stringify({ type: 'joinRoom', roomId: 'ABC123' }));
  }
  if (msg.type === 'snapshot') render(msg);
};

// 20 vezes por segundo
setInterval(() => {
  ws.send(JSON.stringify({
    type: 'input',
    seq: ++seq,
    move: { x: axisX, y: axisY },      // -1..1
    sprint: shiftDown,
    kick: spacePressed,
  }));
}, 50);
```

## 2. Unity (C#)

Use `ClientWebSocket` (nativo, sem pacote extra):

```csharp
using System;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEngine;

public class FutebolClient : MonoBehaviour
{
    ClientWebSocket ws;
    CancellationTokenSource cts = new CancellationTokenSource();
    public string token;          // salve entre sessões (PlayerPrefs)
    int seq;

    async void Start()
    {
        ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri("wss://seu-servidor.com/ws"), cts.Token);
        Send(new { type = "hello", name = "Kaio", token = token });
        _ = ReceiveLoop();
    }

    async Task ReceiveLoop()
    {
        var buffer = new byte[16 * 1024];
        var sb = new StringBuilder();
        while (ws.State == WebSocketState.Open)
        {
            var result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), cts.Token);
            sb.Append(Encoding.UTF8.GetString(buffer, 0, result.Count));
            if (!result.EndOfMessage) continue;

            var json = sb.ToString();
            sb.Clear();
            Handle(json);            // parse com JsonUtility ou Newtonsoft
        }
    }

    void Update()
    {
        var move = new Vector2(Input.GetAxisRaw("Horizontal"), Input.GetAxisRaw("Vertical"));
        if (move.sqrMagnitude > 1f) move.Normalize();

        Send(new
        {
            type = "input",
            seq = ++seq,
            move = new { x = move.x, y = move.y },
            sprint = Input.GetKey(KeyCode.LeftShift),
            kick = Input.GetKey(KeyCode.Space),
        });
    }

    void Send(object payload)
    {
        var bytes = Encoding.UTF8.GetBytes(JsonUtility.ToJson(payload));
        ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token);
    }

    void OnDestroy() => cts.Cancel();
}
```

No Unity, chame o envio de `input` dentro de um `InvokeRepeating("SendInput", 0, 0.05f)` em vez do `Update`, para não mandar 60–120 pacotes por segundo.

## Arena Tóxica

O cliente da Arena usa o endpoint independente `wss://seu-servidor.com/ws/arena` (o futebol continua em `/ws`). Após conectar, envie `hello`; quando receber `welcome`, guarde o token e envie `findMatch` sem código de sala. O servidor inicia uma sala training imediatamente e permite até quatro participantes:

```js
const arena = new WebSocket('wss://seu-servidor.com/ws/arena');
arena.onopen = () => arena.send(JSON.stringify({ type: 'hello', name: 'Jogador', token }));
arena.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.type === 'welcome') {
    token = msg.token; // persistir para reconectar dentro de 60 s
    arena.send(JSON.stringify({ type: 'findMatch' }));
  }
  if (msg.type === 'matchStart') console.log(msg.roomId, msg.self, msg.players);
  if (msg.type === 'playerJoined' || msg.type === 'pose' || msg.type === 'playerLeft') updateArena(msg);
};

arena.send(JSON.stringify({ type: 'pose', seq: ++seq, x, y, z, yaw, pitch, slot, skin, moving, stance }));
// Para sair: arena.send(JSON.stringify({ type: 'leaveRoom' }));
```

Envie poses com `seq` crescente, `x` e `z` finitos dentro de `-25..25`, `y` finito dentro de `0..3.2` e frequência abaixo do limite geral de mensagens. O servidor rejeita teletransportes horizontais depois da primeira pose. Em desenvolvimento, permita a origem do cliente configurando `ARENA_ALLOWED_ORIGINS` no servidor; o padrão inclui `http://127.0.0.1:8765`.

Mapeamento de coordenadas: o campo tem 105 m × 68 m, com o eixo X indo da baliza da casa (0) até a dos visitantes (105). Coloque a câmera olhando para +X e use `posição = new Vector3(x, 0, y)` — ou inverta o Z se quiser a câmera do outro lado.

## 3. Godot 4 (GDScript)

```gdscript
extends Node

var ws := WebSocketPeer.new()
var token := ""
var seq := 0

func _ready() -> void:
    ws.connect_to_url("wss://seu-servidor.com/ws")

func _process(_delta: float) -> void:
    ws.poll()
    while ws.get_available_packet_count() > 0:
        var msg = JSON.parse_string(ws.get_packet().get_string_from_utf8())
        _handle(msg)

    if ws.get_ready_state() == WebSocketPeer.STATE_OPEN and Engine.get_process_frames() % 3 == 0:
        _send_input()

func _handle(msg: Dictionary) -> void:
    match msg.get("type"):
        "welcome":
            token = msg["token"]
            _send({"type": "joinRoom", "roomId": "ABC123"})
        "snapshot":
            _apply_snapshot(msg)

func _send_input() -> void:
    var move := Input.get_vector("left", "right", "up", "down")
    seq += 1
    _send({
        "type": "input",
        "seq": seq,
        "move": {"x": move.x, "y": move.y},
        "sprint": Input.is_action_pressed("sprint"),
        "kick": Input.is_action_just_pressed("kick"),
    })

func _send(data: Dictionary) -> void:
    ws.send_text(JSON.stringify(data))
```

## 4. Netcode: como deixar suave

O servidor manda 15 snapshots por segundo. A 60 fps, isso é um snapshot a cada 4 quadros. Sem tratamento, o movimento fica aos pulos.

### Interpolação (obrigatório)

Guarde os dois últimos snapshots e desenhe com ~100 ms de atraso, interpolando entre eles:

```js
const alpha = (now - lastSnapshotAt) / (1000 / 15);
const x = lerp(prev.x, curr.x, Math.min(alpha, 1));
```

Isso resolve 90% da sensação de "travado". O cliente 3D em `public/index.html` já faz exatamente isso.

### Predição local do seu jogador (opcional, mais fluido)

O seu personagem responde em ~100 ms sem predição. Para eliminar isso, aplique o input localmente com as mesmas constantes (`PLAYER.speed`, `acceleration`) e, a cada snapshot, puxe suavemente a posição prevista para a do servidor (20–30% por snapshot). O campo `seq` de cada jogador no snapshot serve para reconciliar.

### Extrapolação para a bola

Em chutes rápidos, extrapole a bola por até 100 ms usando `vx`/`vy` do snapshot, para ela não "teleportar".

## 5. O que o cliente NÃO deve fazer

- Não enviar posição nem placar — o servidor ignora.
- Não decidir quem fez gol — espere o evento `goal`.
- Não iniciar a partida — ela começa quando todos marcam pronto.
- Não abrir uma segunda conexão para "reconectar" sem o token — você perderia a vaga.
