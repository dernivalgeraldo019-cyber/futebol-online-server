# Integração da Arena Tóxica — `/ws/arena`

Este pacote contém o código-fonte do servidor de futebol do repositório original, mais uma rota WebSocket isolada para o modo de treinamento da Arena Tóxica. O endpoint de futebol `/ws` e seu protocolo permanecem independentes; a Arena usa `/ws/arena` no mesmo host.

## Recursos Arena

- `hello` cria ou retoma a sessão de treinamento. `findMatch` mantém a busca pública sem código, em salas de até quatro jogadores.
- `listPlayers` devolve sessões conectadas e o estado de disponibilidade. O servidor também atualiza o roster quando alguém conecta, entra numa partida ou sai.
- `invitePlayer` envia um convite individual com validade de 30 segundos. `acceptInvite` cria uma sala de treinamento privada compartilhada e envia `matchStart` aos dois clientes; `declineInvite` informa quem convidou. O código da sala não é exposto ao jogador, e filas públicas nunca entram em salas privadas.
- `pose` sincroniza posição, direção, arma, movimento, postura e vida/estado vivo. `shot` retransmite muzzle flash, trajetórias e impactos depois de validar sequência, arma equipada, alcance, origem, pose recente e cadência; o servidor calcula o dano usando os segmentos muzzle→end contra cápsulas dos jogadores vivos na mesma sala. Não existe `targetId` confiável enviado pelo cliente.
- Acertos são interrompidos pelas caixas e paredes sólidas fixas do campo. A vida inicial é 100; dano base: slot 0 pistola 24, slot 1 fuzil 18, slot 3 escopeta 12 por pellet, slot 4 sniper 90, slot 6 UMP 15 e slot 7 MK 30. Headshots multiplicam por 1,5. Ao zerar a vida, `playerDamaged` comunica atacante, vítima, dano, saúde e eliminação; após 2,5 s, `playerRespawn` reaparece com vida cheia em um ponto de spawn. Jogadores eliminados não enviam poses de combate nem podem disparar.
- Convites não transportam tokens de retomada. A sala e as sessões são em memória; uma reinicialização do serviço encerra partidas ativas.

O servidor é autoritativo apenas para dano, vida, eliminação e respawn deste modo de treinamento. Muzzle flash, trajetórias e impactos permanecem efeitos visuais, distintos do cálculo de dano. Isso não altera nem encaminha eventos pelo protocolo de futebol em `/ws`.

## Verificar localmente

Requisitos: Node.js 20 ou superior.

```bash
npm ci
npm test
npm run build
npm start
```

Os testes de `test/arenaWsServer.test.ts` cobrem conexão, matchmaking, poses, eventos de disparo, cálculo de dano, erros, bloqueio por obstáculos, eliminação, respawn, presença, convites e isolamento de salas. A origem do app Android `http://127.0.0.1:8765` está na lista padrão permitida. Em implantação diferente, configure `ARENA_ALLOWED_ORIGINS` com origens separadas por vírgula.

## Publicação

Este pacote contém somente código-fonte; não inclui credenciais nem cria um serviço novo. O `render.yaml` usa auto-deploy, portanto um commit enviado à branch conectada atualiza o serviço Render existente. Confirme que `ARENA_ALLOWED_ORIGINS` inclui as origens necessárias para o cliente.
