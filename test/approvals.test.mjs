import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Approvals } from '../src/core/approvals.mjs';
import { buildTools } from '../src/core/tools.mjs';
import { Catalog } from '../src/core/catalog.mjs';
import { Policy } from '../src/core/permissions.mjs';
import { Memory } from '../src/core/memory.mjs';
import { Skills } from '../src/core/skills.mjs';
import { Audit } from '../src/core/audit.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function tmpDir() {
  const d = join(tmpdir(), 'nexo-appr-' + randomUUID().slice(0, 8));
  mkdirSync(d, { recursive: true });
  return d;
}

function core({ policy = new Policy(), now } = {}) {
  const catalog = new Catalog('/tmp/x.json');
  catalog.commands = [
    { id: 'ver_ram', title: 'Ver RAM', category: 'Memória', cmd: 'Get-RAM', destructive: false },
    // dry-run e gate são testados; a execução real nunca acontece (pwsh não existe no CI Linux
    // e o executor devolve erro de forma uniforme). O comando é inofensivo de propósito.
    { id: 'destrutivo_teste', title: 'Teste destrutivo', category: 'X', cmd: 'Write-Output ok', destructive: true },
  ];
  catalog.byId = new Map(catalog.commands.map((c) => [c.id, c]));
  const approvals = new Approvals(tmpDir(), now ? { now } : {});
  const auditFile = join(tmpDir(), 'audit.jsonl');
  const audit = new Audit(auditFile);
  const memory = new Memory(tmpDir());
  const tools = buildTools({ catalog, policy, memory, skills: new Skills(tmpDir()), audit, approvals, caller: 'teste' });
  return { tools, approvals, auditFile };
}

test('destrutivo: 1ª chamada cria pedido pendente e NÃO executa', async () => {
  const { tools, approvals } = core();
  const r = await tools.get('catalog_run').handler({ id: 'destrutivo_teste', confirm: true });
  assert.equal(r.ok, false);
  assert.match(r.text, /AGUARDANDO APROVAÇÃO HUMANA/);
  assert.match(r.text, /node nexo\.mjs approve [0-9a-f]{8}/);
  assert.equal(approvals.pending().length, 1);
});

test('aprovação pendente (sem humano) não libera', async () => {
  const { tools, approvals } = core();
  await tools.get('catalog_run').handler({ id: 'destrutivo_teste' });
  const [a] = approvals.pending();
  const r = await tools.get('catalog_run').handler({ id: 'destrutivo_teste', approval_id: a.approvalId });
  assert.equal(r.ok, false);
  assert.match(r.text, /ainda não foi dada por um humano/);
});

test('aprovada: libera UMA vez; reuso é bloqueado', async () => {
  const { tools, approvals } = core();
  await tools.get('catalog_run').handler({ id: 'destrutivo_teste' });
  const [a] = approvals.pending();
  assert.equal(approvals.approve(a.approvalId).ok, true);
  const r1 = await tools.get('catalog_run').handler({ id: 'destrutivo_teste', approval_id: a.approvalId });
  assert.doesNotMatch(r1.text, /BLOQUEADO|AGUARDANDO/); // passou do gate (rodou ou falhou ao achar pwsh)
  assert.equal(approvals.get(a.approvalId).status, 'used');
  const r2 = await tools.get('catalog_run').handler({ id: 'destrutivo_teste', approval_id: a.approvalId });
  assert.equal(r2.ok, false);
  assert.match(r2.text, /não vale mais/);
});

test('aprovação de um comando não vale para outro', () => {
  const ap = new Approvals(tmpDir());
  const a = ap.request({ id: 'x', cmd: 'Remove-Item A' });
  ap.approve(a.approvalId);
  const r = ap.consume(a.approvalId, { id: 'x', cmd: 'Remove-Item B' });
  assert.equal(r.ok, false);
  assert.match(r.error, /outro comando/);
});

test('aprovação expira', () => {
  let t = 1000;
  const ap = new Approvals(tmpDir(), { ttlMs: 50, now: () => t });
  const a = ap.request({ id: 'x', cmd: 'y' });
  ap.approve(a.approvalId);
  t += 100;
  assert.equal(ap.consume(a.approvalId, { id: 'x', cmd: 'y' }).ok, false);
});

test('não existe tool para aprovar (só o CLI humano)', () => {
  const { tools } = core();
  for (const name of tools.keys()) assert.doesNotMatch(name, /approv|aprov/);
});

test('CLI approve recusa fora de terminal interativo', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'nexo.mjs'), 'approve', 'deadbeef'], { encoding: 'utf8', input: 'SIM\n' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /não está pendente|terminal interativo/);
});

test('auditoria registra TODAS as tools e esconde o conteúdo da memória', async () => {
  const { tools, auditFile } = core();
  await tools.get('catalog_search').handler({ q: 'ram' });
  await tools.get('memory_save').handler({ content: 'segredo do cliente' });
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.tool === 'catalog_search' && l.caller === 'teste'));
  const mem = lines.find((l) => l.tool === 'memory_save');
  assert.ok(mem);
  assert.doesNotMatch(JSON.stringify(mem), /segredo do cliente/);
  assert.equal(mem.args.content.len, 'segredo do cliente'.length);
});

test('agente: política deny bloqueia destrutivo mesmo com approval_id', async () => {
  const { tools } = core({ policy: new Policy({ destructive: 'deny' }) });
  const r = await tools.get('catalog_run').handler({ id: 'destrutivo_teste', approval_id: 'qualquer' });
  assert.equal(r.ok, false);
  assert.match(r.text, /destructive: 'deny'/);
});

test('catálogo real: correções de risco marcam desligar/reiniciar/limpar logs como destrutivos', () => {
  const cat = Catalog.load(join(ROOT, 'data', 'catalog', 'commands.json'));
  for (const id of ['desligar_agora', 'reiniciar_agora', 'limpar_eventviewer_logs', 'instalar_atualizacoes_pendentes', 'resetar_pilha_tcp_ip']) {
    const c = cat.get(id);
    assert.ok(c, `${id} deve existir`);
    assert.equal(c.destructive, true, `${id} deve ser destrutivo`);
    assert.equal(c.riskTier, 'alto');
  }
  const overrides = JSON.parse(readFileSync(join(ROOT, 'data', 'catalog', 'risk-overrides.json'), 'utf8'));
  for (const id of [...overrides.alto, ...overrides.medio]) assert.ok(cat.get(id), `override aponta para id inexistente: ${id}`);
});
