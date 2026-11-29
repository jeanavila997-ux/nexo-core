// src/mcp/remote-tools.mjs — Perfil FIXO de ferramentas para o servidor remoto (internet).
//
// Só leitura, sempre. Não depende do data/policy.json: mesmo que alguém abra
// shell_mode ou destructive na política, nada disso aparece aqui.
// Fora de propósito: catalog_run (na VPS não há Windows e é execução),
// agent_run (gasta o Ollama e é porta de prompt injection), memory_save
// (injeção persistente) e shell_run.
import { buildTools } from '../core/tools.mjs';
import { Policy } from '../core/permissions.mjs';

export const REMOTE_TOOL_NAMES = Object.freeze([
  'catalog_search',
  'catalog_get',
  'catalog_categories',
  'skills_list',
  'skill_read',
  'memory_search',
]);

export function buildRemoteTools({ catalog, memory, skills, audit, caller = 'mcp-remote' }) {
  // Política travada: mesmo que algum handler tentasse executar, seria negado.
  const locked = new Policy({ destructive: 'deny', shell_mode: 'catalog_only', allow_ids: [], deny_ids: [] });
  const all = buildTools({ catalog, policy: locked, memory, skills, audit, caller });
  const out = new Map();
  for (const name of REMOTE_TOOL_NAMES) {
    const t = all.get(name);
    if (t) out.set(name, t);
  }
  return out;
}

export const REMOTE_INSTRUCTIONS =
  'NEXO (remoto, SOMENTE LEITURA): consulte o catálogo de comandos de manutenção do Windows ' +
  '(catalog_search, catalog_get, catalog_categories), as skills (skills_list, skill_read) e a ' +
  'memória (memory_search). Nada é executado por aqui: para rodar um comando, o usuário usa o ' +
  'NEXO local no próprio PC, com aprovação humana.';

export function remoteResources(core) {
  return [
    {
      uri: 'nexo://catalog',
      name: 'Catálogo completo de comandos (somente leitura)',
      mimeType: 'application/json',
      read: async () => JSON.stringify(core.catalog.commands),
    },
    {
      uri: 'nexo://skills',
      name: 'Skills instaladas (metadados)',
      mimeType: 'application/json',
      read: async () => JSON.stringify(core.skills.list()),
    },
    {
      uri: 'nexo://status',
      name: 'Status do núcleo remoto',
      mimeType: 'application/json',
      read: async () => JSON.stringify({
        mode: 'remote-read-only',
        catalog_size: core.catalog.size,
        categories: core.catalog.categories().length,
        skills: core.skills.list().length,
      }),
    },
  ];
}
