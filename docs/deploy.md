# Colocando o servidor online

O servidor é um processo Node.js único, sem banco de dados: tudo fica em memória. Basta expor **uma porta** (HTTP + WebSocket no mesmo lugar).

O jogo 3D Boneco 3D e seu único modo online estão em `/`; o endpoint multiplayer continua em `/ws`.

## 1. Docker (qualquer VPS)

```bash
docker compose up -d --build
curl http://localhost:8080/health
```

Ou sem compose:

```bash
docker build -t futebol-online .
docker run -d --name futebol -p 8080:8080 --restart unless-stopped \
  -e MATCH_DURATION_SECONDS=300 -e SCORE_LIMIT=5 futebol-online
```

## 2. VPS com domínio + HTTPS/WSS (nginx)

Clientes em `https://` **precisam** de `wss://`. O nginx faz o proxy dos dois protocolos:

```nginx
server {
    listen 443 ssl http2;
    server_name jogo.seudominio.com;

    ssl_certificate     /etc/letsencrypt/live/jogo.seudominio.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/jogo.seudominio.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;   # WebSocket fica aberto por muito tempo
        proxy_send_timeout 3600s;
    }
}
```

Certificado grátis:

```bash
sudo certbot --nginx -d jogo.seudominio.com
```

Se usar Cloudflare, deixe o modo **Full (strict)** e desative o "WebSockets" apenas se for plano antigo — planos atuais suportam normalmente.

## 3. Render

O repositório já contém `render.yaml`. No Render, use **New → Blueprint**, conecte o repositório e confirme o serviço `boneco-3d-server`. O Blueprint usa o `Dockerfile`, configura o health check `/health`, mantém HTTP e WebSocket na mesma porta e monta um disco de 1 GB em `/app/data` para preservar contas.

O serviço está configurado no plano pago `0.5c-512mb` porque o Render só oferece discos persistentes para web services pagos. Sem esse disco, o servidor pode perder `accounts.json` em reinícios ou novos deploys. O Render injeta `PORT` automaticamente; não é preciso fixar essa variável.

O WebSocket funciona nativamente. No plano free a instância dorme após inatividade — a primeira conexão pode levar alguns segundos.

Servidor publicado atualmente: `https://futebol-online-server.onrender.com`. Health check: `/health`; WebSocket seguro: `wss://futebol-online-server.onrender.com/ws`.

O protocolo isolado da Arena Tóxica usa `wss://futebol-online-server.onrender.com/ws/arena`. A nova rota só ficará disponível no serviço Render depois que esta mudança de código for publicada no repositório conectado e o Render concluir o autoDeploy (ou após um deploy manual). Esta alteração local não publica nem atualiza o serviço. Configure `ARENA_ALLOWED_ORIGINS` no Render como lista separada por vírgulas se as origens do cliente forem diferentes dos padrões; essa variável restringe somente `/ws/arena`.

## 4. Railway

```bash
railway init
railway up
```

O Railway detecta o `Dockerfile`. Em Settings → Networking, gere um domínio público. O `PORT` também é injetado automaticamente.

## 5. Fly.io

```bash
fly launch --no-deploy
fly secrets set MATCH_DURATION_SECONDS=300
fly deploy
```

No `fly.toml`, mantenha `internal_port = 8080` e:

```toml
[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = false   # WebSocket não gosta de máquina dormindo
  min_machines_running = 1
```

## Variáveis de ambiente

| Variável | Padrão | Para que serve |
| --- | --- | --- |
| `PORT` | 8080 | porta HTTP/WS |
| `HOST` | 0.0.0.0 | interface de escuta |
| `MAX_ROOMS` | 200 | limite de salas simultâneas |
| `MAX_PLAYERS_PER_ROOM` | 12 | limite padrão por sala |
| `MAX_MESSAGES_PER_SECOND` | 90 | anti-flood por conexão |
| `MATCH_DURATION_SECONDS` | 300 | duração padrão da partida |
| `SCORE_LIMIT` | 5 | gols para encerrar |
| `RECONNECT_GRACE_SECONDS` | 60 | tempo que a vaga fica reservada |
| `ARENA_ALLOWED_ORIGINS` | `http://127.0.0.1:8765,https://futebol-online-server.onrender.com` | origens permitidas apenas em `/ws/arena`, separadas por vírgula |
| `LOG_LEVEL` | info | debug, info, warn, error |
| `ACCOUNT_FILE` | `./data/accounts.json` | arquivo persistente de contas e progresso; use um volume/disk persistente |

## Escala

Uma instância aguenta com folga algumas centenas de jogadores simultâneos, porque a simulação é barata (vetores 2D, 30 ticks/s).

Para escalar horizontalmente há duas rotas:

1. **Salas fixas por instância** (mais simples): coloque um roteador na frente que encaminhe `sala → instância` (ex.: sticky por query string `?room=ABC123`). Cada sala vive inteira numa instância, então não precisa compartilhar estado.
2. **Estado compartilhado**: mover lobby e sessões para Redis e usar Pub/Sub entre instâncias. Só vale a pena acima de alguns milhares de jogadores.

## Monitoramento

- `GET /health` → use como healthcheck do provedor (já configurado no Docker).
- `GET /metrics` → métricas Prometheus (`futebol_rooms_total`, `futebol_players_connected`, `futebol_ticks_total`).
- Logs em JSON-ish com prefixo de sala, fáceis de filtrar: `[sala ABC123]`.

## Checklist antes de abrir para o público

- [ ] Rodando atrás de HTTPS (obrigatório para clientes web e apps mobile com WSS).
- [ ] `SCORE_LIMIT` e `MATCH_DURATION_SECONDS` ajustados ao seu jogo.
- [ ] Healthcheck apontando para `/health`.
- [ ] Backup/versionamento do código no GitHub com CI verde.
- [ ] Volume persistente montado para `ACCOUNT_FILE` (não deixe contas apenas no disco efêmero do container).
- [ ] Código de recuperação entregue ao jogador com segurança.
