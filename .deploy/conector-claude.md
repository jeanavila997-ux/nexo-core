# nexo-core como conector personalizado do Claude (MCP remoto, somente leitura)

> Siga junto com o `VPS_DEPLOY.md`. Nada de IP, porta real, token ou URL de painel neste repositório (ele é público): use os placeholders abaixo e guarde os valores reais no `VPS_DEPLOY.privado.md`.

## O que vai para a internet
`node nexo.mjs serve-remote` sobe um servidor MCP **somente leitura**:

| Tool | O que faz |
|---|---|
| `catalog_search`, `catalog_get`, `catalog_categories` | Consulta o catálogo de comandos |
| `skills_list`, `skill_read` | Lê as skills instaladas |
| `memory_search` | Busca na memória **da VPS** (não a do seu PC) |

Fica de fora, sempre (não depende do `policy.json`): `catalog_run`, `agent_run`, `memory_save`, `shell_run`. Na VPS não há Windows, e executar comando pela internet não é o objetivo.

Proteções do `serve-remote`:
- escuta só em `127.0.0.1`, e o Traefik publica em HTTPS na porta 443;
- `Authorization: Bearer <token>` obrigatório, com token de 32 ou mais caracteres;
- `Host` precisa estar em `NEXO_REMOTE_HOSTS`, e um `Origin` desconhecido é recusado;
- Streamable HTTP conforme a spec MCP 2025-06-18 (405 em GET, 202 sem corpo, validação de `MCP-Protocol-Version`);
- 60 req/min por IP (`NEXO_REMOTE_RPM`), corpo até 256 KB, timeout de 15 s por requisição e 10 s por tool;
- auditoria de toda requisição em `data/logs/audit.jsonl`, sem corpo e sem token.

## 1. Preparar na VPS (só depois do sim do Jean)
```bash
cd /opt/apps
git clone https://github.com/jeanavila997-ux/nexo-core
cd nexo-core && git checkout main        # deploy só a partir da main, após o merge

# token forte, gerado NA VPS (nunca no chat, nunca no Git)
umask 077
TOKEN=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")
cat > .env <<EOT
NEXO_MCP_TOKEN=$TOKEN
NEXO_REMOTE_HOSTS=nexo.<IP-COM-HIFENS>.sslip.io
NEXO_REMOTE_PORT=<porta>
EOT
chmod 600 .env
```

## 2. Subir com Docker atrás do Traefik (modelo do VPS_DEPLOY, seção 6)
`docker-compose.yml` (fica só na VPS; inclua em `.git/info/exclude`):
```yaml
name: nexo-core
services:
  app:
    image: node:22-alpine
    restart: unless-stopped
    network_mode: host               # o Traefik (host) alcança 127.0.0.1:<porta>
    user: "1000:1000"
    working_dir: /app
    command: ["node", "nexo.mjs", "serve-remote"]
    env_file: .env
    volumes:
      - ./:/app:ro                   # código só leitura
      - ./data/memory:/app/data/memory
      - ./data/logs:/app/data/logs
    labels:
      - traefik.enable=true
      - traefik.http.routers.nexo.rule=Host(`nexo.<IP-COM-HIFENS>.sslip.io`)
      - traefik.http.routers.nexo.entrypoints=websecure
      - traefik.http.routers.nexo.tls.certresolver=letsencrypt
      - traefik.http.services.nexo.loadbalancer.server.port=<porta>
```
Sem `basicauth` no Traefik: o Claude manda o Bearer, e o próprio servidor confere. Não publique `ports:`.

```bash
mkdir -p data/memory data/logs && chown -R 1000:1000 data
docker compose up -d
curl -s http://127.0.0.1:<porta>/health                            # {"ok":true,...,"mode":"remote-read-only"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://nexo.<IP-COM-HIFENS>.sslip.io/mcp   # 401 sem token
```

## 3. Adicionar no Claude (Personalizar → Conectores → Adicionar conector personalizado)
1. **URL**: `https://nexo.<IP-COM-HIFENS>.sslip.io/mcp` (porta 443, sem `:porta` na URL).
2. **Autenticação**: "Sem entrada".
3. **Cabeçalhos de solicitação**: nome `Authorization`, valor `Bearer <token>` (com a palavra `Bearer` e o espaço).
   - Esse recurso está em **beta para um grupo limitado** de contas (docs claude.com, "Authenticate with request headers"). Se a seção não aparecer, este servidor ainda não serve: o próximo passo é OAuth.
4. Teste no chat: "use o nexo para buscar comandos de limpeza".

## 4. Operação
- Trocar o token: gere outro, troque no `.env`, rode `docker compose restart` e atualize o cabeçalho no Claude.
- Ver acessos: `tail -n 50 data/logs/audit.jsonl`.
- Desligar: `docker compose down`.

## Próximos passos (fora deste PR)
- **OAuth 2.1** (metadados de recurso protegido e `WWW-Authenticate` com `resource_metadata`) para quem não tem os cabeçalhos em beta.
- Opcional: middleware `ratelimit` também no Traefik.
