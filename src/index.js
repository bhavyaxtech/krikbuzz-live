import { makeGemini } from './ai.js';
import { createMatchServer } from './server.js';

const { env } = process;
const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const port = Number(env.PORT || env.SERVER_PORT || 3000);
const interval = Number(env.BALL_INTERVAL_MS || 2800);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
if (!Number.isInteger(interval) || interval < 250 || interval > 3000) throw new Error('BALL_INTERVAL_MS must be between 250 and 3000');
const match = await createMatchServer({
  dbPath: env.DB_PATH || './data/krikbuzz.sqlite',
  interval,
  generate: makeGemini(env.GEMINI_API_KEY, model),
  aiChoiceScope: env.GEMINI_REUSE_CHOICES === 'true' ? 'v1:' + model : undefined,
  seedDemoFan: env.SEED_DEMO_FAN === 'true',
  admin: env.ADMIN_EMAIL || env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : undefined,
  trustProxy: env.TRUST_PROXY === '1',
});
match.server.listen(port, '0.0.0.0', () => console.log(`Krikbuzz Live listening on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await match.close();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
