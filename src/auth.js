import { transaction } from './store.js';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const digest = token => createHash('sha256').update(token).digest('hex');
export const validPassword = value => typeof value === 'string' && value.length >= 8 && value.length <= 128;
export const cleanEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const validEmail = value => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 64);
  return `${salt}:${key.toString('hex')}`;
}

export async function checkPassword(password, stored) {
  const [salt, expected] = (stored || `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');
  const key = await derive(password, salt, 64);
  return timingSafeEqual(key, Buffer.from(expected, 'hex')) && Boolean(stored);
}

export function publicUser({ id, email, name, role }) {
  return { id, email, name, role };
}

export function startSession(db, user) {
  const token = randomBytes(32).toString('base64url');
  const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), user.id, expires);
  return { token, user: publicUser(user) };
}

export function authenticate(db, header) {
  const token = /^Bearer ([\w-]{43})$/i.exec(header ?? '')?.[1];
  return token && db.prepare(`
    SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.digest = ? AND s.expires > ?
  `).get(digest(token), Date.now());
}

export function revoke(db, header) {
  db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest(header.slice(7)));
}

export async function seedUser(db, { email, password, name, role }) {
  if (!validEmail(email) || !validPassword(password)) {
    console.warn('Invalid account seed settings. Skipping bootstrap.');
    return;
  }
  const existing = db.prepare('SELECT id, role, password FROM users WHERE email = ?').get(email);
  if (existing && existing.role !== role) {
    console.warn('Seed account role conflict. Existing user left unchanged.');
    return;
  }
  if (existing && (role !== 'admin' || await checkPassword(password, existing.password))) return;
  const stored = await hashPassword(password);
  if (!existing) {
    db.prepare('INSERT OR IGNORE INTO users (email, password, name, role) VALUES (?, ?, ?, ?)').run(email, stored, name, role);
    return;
  }
  transaction(db, () => {
    db.prepare("UPDATE users SET password = ? WHERE id = ? AND role = 'admin'").run(stored, existing.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
  });
}
