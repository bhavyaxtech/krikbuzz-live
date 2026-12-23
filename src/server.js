import { fileURLToPath } from 'node:url';
import { createMatchServer as createService } from './match-service.js';
import { openStore } from './sqlite.js';
import { makeHub } from './realtime.js';

const staticRoot = fileURLToPath(new URL('../public/', import.meta.url));

export function createMatchServer({ dbPath = ':memory:', ...options } = {}) {
  return createService({ ...options, database: openStore(dbPath), hubFactory: makeHub, staticRoot });
}
