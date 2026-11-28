// src/core/approvals.mjs — Aprovação HUMANA de comandos destrutivos.
//
// Por que existe: `confirm: true` é um campo que o próprio chamador (um LLM)
// preenche — não prova que um humano concordou. Agora um comando destrutivo:
//   1. gera um pedido pendente (id curto) preso ao comando EXATO (id + texto + params);
//   2. só um humano, num terminal interativo, aprova com `node nexo.mjs approve <id>`;
//   3. a execução consome a aprovação UMA vez, dentro do prazo, e só se o comando
//      for idêntico ao aprovado (hash). Qualquer mudança exige novo pedido.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';

export const APPROVAL_TTL_MS = 10 * 60 * 1000; // 10 minutos

export function commandHash(id, cmdText) {
  return createHash('sha256').update(`${id}\n${cmdText}`, 'utf8').digest('hex');
}

export class Approvals {
  constructor(dir, { ttlMs = APPROVAL_TTL_MS, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.file = join(dir, 'approvals.json');
    this.ttlMs = ttlMs;
    this.now = now;
    mkdirSync(dir, { recursive: true });
  }

  _read() {
    if (!existsSync(this.file)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  _write(list) {
    // Mantém só os últimos 200 registros; grava de forma atômica.
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(list.slice(-200), null, 2), 'utf8');
    renameSync(tmp, this.file);
  }

  _expired(a) {
    return this.now() > a.expiresAt;
  }

  // Cria (ou reaproveita) um pedido pendente para o comando exato.
  request({ id, title = '', cmd }) {
    const hash = commandHash(id, cmd);
    const list = this._read();
    const open = list.find((a) => a.hash === hash && a.status === 'pending' && !this._expired(a));
    if (open) return open;
    const entry = {
      approvalId: randomBytes(4).toString('hex'),
      id,
      title,
      cmd,
      hash,
      status: 'pending',
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
    };
    list.push(entry);
    this._write(list);
    return entry;
  }

  get(approvalId) {
    return this._read().find((a) => a.approvalId === approvalId) ?? null;
  }

  pending() {
    return this._read().filter((a) => a.status === 'pending' && !this._expired(a));
  }

  _setStatus(approvalId, from, to) {
    const list = this._read();
    const a = list.find((x) => x.approvalId === approvalId);
    if (!a) return { ok: false, error: `Pedido '${approvalId}' não existe. Veja: node nexo.mjs approvals` };
    if (this._expired(a)) return { ok: false, error: `Pedido '${approvalId}' expirou. Peça de novo pelo catalog_run.` };
    if (a.status !== from) return { ok: false, error: `Pedido '${approvalId}' está '${a.status}', não '${from}'.` };
    a.status = to;
    a[`${to}At`] = this.now();
    // Ao aprovar, o prazo recomeça: o humano acabou de olhar o comando.
    if (to === 'approved') a.expiresAt = this.now() + this.ttlMs;
    this._write(list);
    return { ok: true, approval: a };
  }

  // Só deve ser chamado pelo CLI interativo (humano). Nunca exposto como tool.
  approve(approvalId) {
    return this._setStatus(approvalId, 'pending', 'approved');
  }

  reject(approvalId) {
    return this._setStatus(approvalId, 'pending', 'rejected');
  }

  // Consome a aprovação: precisa estar 'approved', no prazo, e o comando idêntico.
  consume(approvalId, { id, cmd }) {
    const a = this.get(String(approvalId ?? ''));
    if (!a) return { ok: false, error: `Aprovação '${approvalId}' não existe.` };
    if (a.status === 'pending') {
      return { ok: false, error: `Aprovação '${approvalId}' ainda não foi dada por um humano. Peça para rodar no terminal: node nexo.mjs approve ${approvalId}` };
    }
    if (a.status !== 'approved') return { ok: false, error: `Aprovação '${approvalId}' está '${a.status}' e não vale mais.` };
    if (this._expired(a)) return { ok: false, error: `Aprovação '${approvalId}' expirou. Peça de novo.` };
    if (a.hash !== commandHash(id, cmd)) {
      return { ok: false, error: `Aprovação '${approvalId}' foi dada para outro comando ou outros parâmetros. Peça de novo.` };
    }
    return this._setStatus(approvalId, 'approved', 'used');
  }
}
