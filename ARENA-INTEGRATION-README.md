# Integração da Arena Tóxica — `/ws/arena`

Este pacote contém o código-fonte do servidor de futebol do repositório original, mais uma rota WebSocket isolada para o modo de treinamento da Arena Tóxica. O endpoint de futebol `/ws` e seu protocolo não foram alterados; o endpoint novo é `/ws/arena`.

## Verificar localmente

Requisitos: Node.js 20 ou superior.

```bash
npm ci
npm test
npm run build
npm start
```

O protocolo da Arena é documentado em `docs/protocolo.md` e `docs/integracao.md`. A origem do app Android `http://127.0.0.1:8765` está na lista padrão permitida. Em implantação diferente, configure `ARENA_ALLOWED_ORIGINS` com origens separadas por vírgula.

## Publicação

Este pacote contém somente código-fonte; não inclui credenciais nem cria um serviço novo. O `render.yaml` usa auto-deploy, portanto o envio de um commit à branch conectada pode publicar a alteração no serviço Render existente. Confirme que `ARENA_ALLOWED_ORIGINS` inclui as origens necessárias para o cliente.
