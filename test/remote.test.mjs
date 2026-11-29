import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { serveRemote, MIN_TOKEN_LEN } from '../src/mcp/remote.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';
import { buildRemoteTools, REMOTE_TOOL_NAMES, remoteResources, REMOTE_INSTRUCTIONS } from '../src/mcp/remote-tools.mjs';
import { Catalog } from '../src/core/catalog.mjs';
import { Memory } from '../src/core/memory.mjs';
import { Skills } from '../src/core/skills.mjs';
import { Audit } from '../src/core/audit.mjs';

const TOKEN = 'x'.repeat(MIN_TOKEN_LEN) + '-teste';
const HOST = 'nexo.exemplo.test';

function tmpDir() {
  const d = join(tmpdir(), 'nexo-remote-' + randomUUID().slice(0, 8));
  mkdirSync(d, { recursive: true });
  return d;
}

function makeCore() {
  const catalog = new Catalog('/tmp/x.json');
  catalog.commands = [
    { id: 'ver_ram', title: 'Ver Uso de RAM', category: 'Memória', cmd: 'Get-RAM', destructive: false },
    { id: 'desligar_agora', title: 'Desligar', category: 'Outros', cmd: 'Stop-Computer -Force', destructive: true },
  ];
  catalog.byId = new Map(catalog.commands.map((c) => [c.id, c]));
  const auditFile = join(tmpDir(), 'audit.jsonl');
  return { catalog, memory: new Memory(tmpDir()), skills: new Skills(tmpDir()), audit: new Audit(auditFile), auditFile };
}

async function start(opts = {}) {
  const core = makeCore();
  const tools = buildRemoteTools(core);
  const server = createMcpServer({ tools, resources: remoteResources(core), instructions: REMOTE_INSTRUCTIONS });
  const srv = await serveRemote(server, { port: 0, token: TOKEN, allowedHosts: [HOST], audit: core.audit, ...opts });
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, base, core, tools };
}

const H = (extra = {}) => ({
  host: HOST,
  authorization: `Bearer ${TOKEN}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...extra,
});

// fetch não deixa trocar o Host; usamos node:http direto.
import { request } from 'node:http';
function call(base, { method = 'POST', path = '/mcp', headers = H(), body } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('remoto: recusa subir sem token forte, fora do loopback ou sem hosts', async () => {
  const server = createMcpServer({ tools: new Map() });
  await assert.rejects(serveRemote(server, { port: 0, token: 'curto', allowedHosts: [HOST] }), /32\+/);
  await assert.rejects(serveRemote(server, { port: 0, host: '0.0.0.0', token: TOKEN, allowedHosts: [HOST] }), /loopback/);
  await assert.rejects(serveRemote(server, { port: 0, token: TOKEN, allowedHosts: [] }), /NEXO_REMOTE_HOSTS/);
});

test('remoto: só expõe tools de leitura (sem catalog_run, agent_run, memory_save, shell_run)', async () => {
  const { tools } = await start().then(async (x) => { x.srv.close(); return x; });
  assert.deepEqual([...tools.keys()].sort(), [...REMOTE_TOOL_NAMES].sort());
  for (const n of ['catalog_run', 'agent_run', 'memory_save', 'shell_run']) assert.ok(!tools.has(n), n);
});

test('remoto: fluxo MCP básico (initialize, tools/list, tools/call)', async () => {
  const { srv, base } = await start();
  try {
    let r = await call(base, { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } } });
    assert.equal(r.status, 200);
    assert.match(r.json().result.instructions, /SOMENTE LEITURA/);
    r = await call(base, { headers: H({ 'mcp-protocol-version': '2025-06-18' }), body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
    const names = r.json().result.tools.map((t) => t.name);
    assert.ok(names.includes('catalog_search') && !names.includes('catalog_run'));
    r = await call(base, { body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'catalog_search', arguments: { q: 'ram' } } } });
    assert.equal(r.status, 200);
    assert.match(r.json().result.content[0].text, /ver_ram/);
    assert.equal(r.json().result.ms, undefined, 'sem campos fora do protocolo');
    r = await call(base, { body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'catalog_run', arguments: { id: 'desligar_agora' } } } });
    assert.equal(r.json().error.code, -32602, 'catalog_run nem existe no remoto');
  } finally { srv.close(); }
});

test('remoto: sem token ou token errado → 401 com WWW-Authenticate', async () => {
  const { srv, base } = await start();
  try {
    let r = await call(base, { headers: H({ authorization: '' }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 401);
    assert.match(r.headers['www-authenticate'], /Bearer/);
    r = await call(base, { headers: H({ authorization: `Bearer ${TOKEN}x` }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 401);
  } finally { srv.close(); }
});

test('remoto: Host fora da lista e Origin estranho → 403', async () => {
  const { srv, base } = await start();
  try {
    let r = await call(base, { headers: H({ host: 'atacante.test' }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 403);
    r = await call(base, { headers: H({ origin: 'https://atacante.test' }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 403);
  } finally { srv.close(); }
});

test('remoto: conformidade Streamable HTTP (405, 202 sem corpo, versão, lote)', async () => {
  const { srv, base } = await start();
  try {
    let r = await call(base, { method: 'GET' });
    assert.equal(r.status, 405);
    assert.equal(r.headers.allow, 'POST');
    r = await call(base, { method: 'DELETE' });
    assert.equal(r.status, 405);
    r = await call(base, { body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(r.status, 202);
    assert.equal(r.text, '');
    r = await call(base, { headers: H({ 'mcp-protocol-version': '1999-01-01' }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 400);
    r = await call(base, { body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
    assert.equal(r.status, 400);
    r = await call(base, { headers: H({ accept: 'text/html' }), body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 406);
    r = await call(base, { headers: H({ 'content-type': 'text/plain' }), body: 'x' });
    assert.equal(r.status, 415);
  } finally { srv.close(); }
});

test('remoto: corpo grande → 413; excesso de requisições → 429', async () => {
  const { srv, base } = await start({ maxBodyBytes: 1024, rateLimit: { windowMs: 60_000, max: 3 } });
  try {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'a'.repeat(5000) } });
    const r1 = await call(base, { body: big }).catch(() => ({ status: 413 }));
    assert.equal(r1.status, 413);
    await call(base, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    await call(base, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    const r = await call(base, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['retry-after']) > 0);
  } finally { srv.close(); }
});

test('remoto: health sem token e sem dados sensíveis; auditoria sem token', async () => {
  const { srv, base, core } = await start();
  try {
    const r = await call(base, { method: 'GET', path: '/health', headers: { host: HOST } });
    assert.equal(r.status, 200);
    assert.equal(r.json().mode, 'remote-read-only');
    await call(base, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_search', arguments: { q: 'ram' } } } });
    const log = readFileSync(core.auditFile, 'utf8');
    assert.match(log, /http:remote/);
    assert.match(log, /tools\/call catalog_search/);
    assert.doesNotMatch(log, new RegExp(TOKEN));
  } finally { srv.close(); }
});
