# Integração da Arena Tóxica — `/ws/arena`

Este pacote contém o código-fonte do servidor de futebol do repositório original, mais uma rota WebSocket isolada para o modo de treinamento da Arena Tóxica. O endpoint de futebol `/ws` e seu protocolo permanecem independentes; a Arena usa `/ws/arena` no mesmo host.

## Recursos Arena

- `hello` cria ou retoma a sessão de treinamento. `findMatch` mantém a busca pública sem código, em salas de até quatro jogadores.
- `listPlayers` devolve sessões conectadas e o estado de disponibilidade. O servidor também atualiza o roster quando alguém conecta, entra numa partida ou sai.
- `invitePlayer` envia um convite individual com validade de 30 segundos. `acceptInvite` cria uma sala de treinamento privada compartilhada e envia `matchStart` aos dois clientes; `declineInvite` informa quem convidou. O código da sala não é exposto ao jogador, e filas públicas nunca entram em salas privadas.
- `pose` sincroniza posição, direção, arma, movimento e postura. `shot` retransmite muzzle flash, trajetórias e impactos depois de validar sequência, alcance, origem e cadência.
- Convites não transportam tokens de retomada. A sala e as sessões são em memória; uma reinicialização do serviço encerra partidas ativas.

O serviço retransmite poses e efeitos; alvos, acertos e pontuação de treino permanecem locais ao cliente. O protocolo não é um árbitro competitivo para dano ou resultados.

## Verificar localmente

Requisitos: Node.js 20 ou superior.

```bash
npm ci
npm test
npm run build
npm start
```

Os testes de `test/arenaWsServer.test.ts` cobrem conexão, matchmaking, poses, eventos de disparo, presença, convites e isolamento de salas. A origem do app Android `http://127.0.0.1:8765` está na lista padrão permitida. Em implantação diferente, configure `ARENA_ALLOWED_ORIGINS` com origens separadas por vírgula.

## Publicação

Este pacote contém somente código-fonte; não inclui credenciais nem cria um serviço novo. O `render.yaml` usa auto-deploy, portanto um commit enviado à branch conectada atualiza o serviço Render existente. Confirme que `ARENA_ALLOWED_ORIGINS` inclui as origens necessárias para o cliente.
