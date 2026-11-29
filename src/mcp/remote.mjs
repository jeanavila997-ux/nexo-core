// src/mcp/remote.mjs — Transporte MCP Streamable HTTP para a INTERNET (atrás do Traefik).
//
// Diferente do http.mjs (uso local): aqui tudo é obrigatório.
// - Escuta só em loopback; o Traefik (HTTPS 443) é quem publica.
// - Bearer token obrigatório (32+ caracteres), comparação em tempo constante.
// - Host precisa estar em NEXO_REMOTE_HOSTS; Origin, se vier, precisa estar na lista.
// - Conformidade com a spec MCP (2025-06-18, Streamable HTTP):
//   GET/DELETE em /mcp → 405 (sem SSE, sem sessões);
//   notificação/resposta → 202 sem corpo;
//   MCP-Protocol-Version inválida → 400; lote JSON-RPC (array) → 400.
// - Limite de requisições por IP, corpo máximo, timeout de requisição e de tool.
// - Auditoria de toda requisição (sem corpo, sem token).
import { createServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { SUPPORTED_VERSIONS } from './server.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
export const MIN_TOKEN_LEN = 32;

function tokenMatches(given, expected) {
  // Compara hashes de tamanho fixo: não vaza o tamanho do token esperado.
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b) && String(given).length === String(expected).length;
}

function hostnameOf(hostHeader = '') {
  const h = String(hostHeader).trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

// Limite simples por IP em janela fixa (memória do processo).
function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || now - e.start >= windowMs) {
      e = { start: now, count: 0 };
      hits.set(key, e);
      if (hits.size > 10000) hits.clear(); // proteção de memória
    }
    e.count++;
    return { ok: e.count <= max, retryAfterS: Math.ceil((e.start + windowMs - now) / 1000) };
  };
}

export function serveRemote(
  server,
  {
    port = 8788,
    host = '127.0.0.1',
    token = process.env.NEXO_MCP_TOKEN || '',
    allowedHosts = [],
    allowedOrigins = [],
    rateLimit = { windowMs: 60_000, max: 60 },
    maxBodyBytes = 256 * 1024,
    requestTimeoutMs = 15_000,
    toolTimeoutMs = 10_000,
    audit = null,
    version = '0.1.0',
  } = {},
) {
  if (!LOOPBACK.has(host)) {
    return Promise.reject(new Error('serve-remote escuta só em loopback (127.0.0.1); o Traefik publica em HTTPS'));
  }
  if (String(token).length < MIN_TOKEN_LEN) {
    return Promise.reject(new Error(`NEXO_MCP_TOKEN obrigatório com ${MIN_TOKEN_LEN}+ caracteres`));
  }
  const hosts = new Set(allowedHosts.map((h) => hostnameOf(h)).filter(Boolean));
  if (!hosts.size) {
    return Promise.reject(new Error('defina NEXO_REMOTE_HOSTS (ex.: nexo.seu-dominio) — Host fora da lista é recusado'));
  }
  const origins = new Set(allowedOrigins.map((o) => String(o).toLowerCase().replace(/\/+$/, '')));
  const limit = rateLimiter(rateLimit);

  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      const t0 = Date.now();
      // Atrás do Traefik (mesma máquina) o IP real vem em X-Forwarded-For.
      const peer = req.socket.remoteAddress ?? '';
      const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
      const ip = (LOOPBACK.has(peer) || peer === '::ffff:127.0.0.1') && fwd ? fwd : peer;

      const finish = (code, body, headers = {}, info = {}) => {
        const h = { ...headers };
        if (body !== undefined) h['content-type'] = 'application/json';
        res.writeHead(code, h);
        res.end(body === undefined ? undefined : JSON.stringify(body));
        audit?.log({
          tool: 'http:remote',
          caller: `mcp-remote ${ip}`,
          args: { method: req.method, path: req.url, status: code, ...info },
          ok: code < 400,
          ms: Date.now() - t0,
          summary: info.rpc ?? '',
        });
      };

      const url = String(req.url ?? '').split('?')[0];
      if (req.method === 'GET' && url === '/health') {
        return finish(200, { ok: true, server: 'nexo-core', mode: 'remote-read-only', version });
      }

      const rl = limit(ip);
      if (!rl.ok) return finish(429, { error: 'muitas requisições; tente depois' }, { 'retry-after': String(rl.retryAfterS) });

      if (!hosts.has(hostnameOf(req.headers.host))) return finish(403, { error: 'host não permitido' });

      if (req.headers.origin !== undefined) {
        const o = String(req.headers.origin).toLowerCase().replace(/\/+$/, '');
        if (!origins.has(o)) return finish(403, { error: 'origem não permitida' });
      }

      const auth = String(req.headers.authorization ?? '');
      const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!given || !tokenMatches(given, token)) {
        return finish(401, { error: 'token ausente ou inválido (Authorization: Bearer)' }, { 'www-authenticate': 'Bearer realm="nexo-core"' });
      }

      if (url !== '/mcp') return finish(404, { error: 'rota desconhecida' });
      if (req.method !== 'POST') {
        // Sem SSE e sem sessões: a spec manda 405 para GET (e permite para DELETE).
        return finish(405, { error: 'use POST em /mcp' }, { allow: 'POST' });
      }

      const pv = req.headers['mcp-protocol-version'];
      if (pv !== undefined && !SUPPORTED_VERSIONS.includes(String(pv))) {
        return finish(400, { error: `MCP-Protocol-Version não suportada: ${pv}` });
      }
      const accept = String(req.headers.accept ?? '*/*');
      if (!/application\/json|\*\/\*|application\/\*/.test(accept)) {
        return finish(406, { error: 'Accept precisa incluir application/json' });
      }
      if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
        return finish(415, { error: 'use content-type: application/json' });
      }

      const chunks = [];
      let size = 0;
      let aborted = false;
      req.on('data', (d) => {
        if (aborted) return;
        size += d.length;
        if (size > maxBodyBytes) {
          aborted = true;
          finish(413, { error: `corpo acima de ${maxBodyBytes} bytes` }, { connection: 'close' });
          req.destroy();
          return;
        }
        chunks.push(d);
      });
      req.on('end', async () => {
        if (aborted) return;
        let msg;
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
        } catch {
          return finish(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } });
        }
        if (Array.isArray(msg)) {
          return finish(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'lote JSON-RPC não é suportado' } });
        }
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
          return finish(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'requisição JSON-RPC inválida' } });
        }
        const rpc = msg.method === 'tools/call' ? `tools/call ${String(msg.params?.name ?? '').slice(0, 60)}` : String(msg.method ?? 'resposta').slice(0, 60);
        // Notificação ou resposta do cliente: 202 sem corpo.
        if (msg.method === undefined || msg.id === undefined || msg.id === null) {
          if (msg.method !== undefined) await server.handle(msg);
          return finish(202, undefined, {}, { rpc });
        }
        let timer;
        const timeout = new Promise((r) => {
          timer = setTimeout(() => r({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'tempo esgotado' } }), toolTimeoutMs);
        });
        const out = await Promise.race([server.handle(msg), timeout]);
        clearTimeout(timer);
        return finish(200, out, {}, { rpc });
      });
    });
    srv.requestTimeout = requestTimeoutMs;
    srv.headersTimeout = Math.min(requestTimeoutMs, 10_000);
    srv.on('error', reject);
    srv.listen(port, host, () => resolve(srv));
  });
}
