import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { bucketOf, newInnings, outcome, playDelivery, pointsFor, scorecard, teams, upcoming } from './cricket.js';

export function initializeStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS replay_blocks (
      match_id TEXT NOT NULL, first_seq INTEGER NOT NULL, frames BLOB NOT NULL,
      PRIMARY KEY(match_id,first_seq)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan', 'admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL REFERENCES matches(id), seq INTEGER NOT NULL,
      innings INTEGER NOT NULL, over INTEGER NOT NULL, batter TEXT NOT NULL,
      bat_runs INTEGER NOT NULL, payload TEXT NOT NULL, ai_line TEXT,
      ${db.edge ? 'next_state TEXT NOT NULL,' : ''}
      PRIMARY KEY(match_id, seq)
    ) ${db.edge ? 'WITHOUT ROWID' : ''};
    ${db.edge ? '' : `
      CREATE INDEX IF NOT EXISTS balls_innings ON balls(match_id, innings, seq);
      CREATE INDEX IF NOT EXISTS commentary_pending ON balls(match_id, seq) WHERE ai_line IS NULL;
    `}
    CREATE TABLE IF NOT EXISTS predictions (
      match_id TEXT NOT NULL REFERENCES matches(id), user_id INTEGER NOT NULL REFERENCES users(id),
      innings INTEGER NOT NULL, over INTEGER NOT NULL, bucket TEXT NOT NULL,
      points INTEGER, void INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      PRIMARY KEY(match_id, user_id, innings, over)
    );
    CREATE INDEX IF NOT EXISTS predictions_over ON predictions(match_id, innings, over);
    CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id),
      user_id INTEGER NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_match ON chat(match_id, id);
    CREATE TABLE IF NOT EXISTS chat_attempts (
      user_id INTEGER NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_attempts_time ON chat_attempts(created_at);
    CREATE INDEX IF NOT EXISTS chat_attempts_user ON chat_attempts(user_id, created_at);
    CREATE TABLE IF NOT EXISTS ai_choices (
      scope TEXT NOT NULL, name TEXT NOT NULL, choice TEXT NOT NULL,
      PRIMARY KEY(scope, name)
    );
    CREATE TABLE IF NOT EXISTS innings_summaries (
      match_id TEXT NOT NULL REFERENCES matches(id), innings INTEGER NOT NULL, highlights TEXT NOT NULL,
      PRIMARY KEY(match_id, innings)
    );
  `);
  db.prepare('INSERT OR IGNORE INTO matches VALUES (?, 0, ?)').run('demo', JSON.stringify(newInnings()));
  return db;
}

export function transaction(db, work) {
  if (db.edge) return db.transactionSync(work);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function matchState(db, id) {
  const latest = db.edge && db.prepare('SELECT seq, next_state AS state FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1').get(id);
  const row = latest || db.prepare('SELECT seq, state FROM matches WHERE id = ?').get(id);
  return row && { seq: row.seq, state: decodePayload(row.state) };
}

export function describeMatch(id, { seq, state }) {
  return {
    id, seq, status: 'live', title: 'Mumbai Mariners vs Bengaluru Bolts',
    venue: 'Wankhede Stadium, Mumbai', teams: teams.map(({ code, name }) => ({ code, name })),
    oversPerInnings: 5, score: scorecard(state), prediction: upcoming(state),
  };
}

export function advance(db, id, choose = outcome, commentate = () => null) {
  return transaction(db, () => {
    const current = matchState(db, id);
    let state = current.state;
    if (state.complete) {
      state = newInnings(state.innings + 1, state.innings % 2 ? state.runs + 1 : null);
    }
    const seq = current.seq + 1;
    if (current.state.complete) {
      state.inningsStart = seq;
      state.previousInningsEnd = seq - 1;
      state.gameStart = state.innings % 2 ? seq : current.state.gameStart ?? 0;
    } else if (!state.inningsStart) {
      state = { ...state, inningsStart: current.seq ? 0 : seq, gameStart: current.seq ? 0 : seq };
    }
    const delivery = playDelivery(state, choose(state));
    const { settled } = delivery;
    const ball = {
      ...delivery.ball, type: 'ball', matchId: id, seq, timestamp: Date.now(),
      prediction: upcoming(delivery.state),
      inningsStart: state.inningsStart, gameStart: state.gameStart,
    };
    const aiLine = commentate(ball);
    ball.commentary = aiLine ?? basicCommentary(ball);
    if (aiLine) ball.ai = true;
    if (settled) {
      const answer = bucketOf(settled.runs);
      const update = db.prepare('UPDATE predictions SET points = ? WHERE match_id = ? AND innings = ? AND over = ? AND bucket = ?');
      for (const bucket of ['0-5', '6-10', '11+']) {
        update.run(pointsFor(bucket, answer), id, settled.innings, settled.over, bucket);
      }
      ball.overResult = { ...settled, bucket: answer };
      if (ball.score.complete) {
        db.prepare('UPDATE predictions SET void = 1 WHERE match_id = ? AND innings = ? AND over > ?')
          .run(id, ball.innings, ball.over);
      }
    }
    const payload = JSON.stringify(ball);
    const nextState = JSON.stringify(delivery.state);
    if (db.edge) {
      db.prepare('INSERT INTO balls (match_id, seq, innings, over, batter, bat_runs, payload, ai_line, next_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, seq, ball.innings, ball.over, ball.batter, ball.batRuns,
          db.compact ? pack(ball) : deflateRawSync(payload), aiLine ? '' : null,
          db.compact ? pack(delivery.state) : deflateRawSync(nextState));
    } else {
      db.prepare('INSERT INTO balls (match_id, seq, innings, over, batter, bat_runs, payload, ai_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, seq, ball.innings, ball.over, ball.batter, ball.batRuns, payload, aiLine);
      db.prepare('UPDATE matches SET seq = ?, state = ? WHERE id = ?').run(seq, nextState, id);
    }
    return ball;
  });
}

export function basicCommentary(ball) {
  if (ball.kind === 'no-ball' && ball.score?.complete) {
    return `No-ball from ${ball.bowler}${ball.batRuns ? ', plus four off the bat' : ''}. ${ball.score.battingTeam} complete the chase!`;
  }
  if (ball.wicket) return `${ball.bowler} dismisses ${ball.batter}.`;
  if (ball.kind === 'wide') return `Wide from ${ball.bowler}.`;
  if (ball.kind === 'no-ball') return ball.batRuns ? `No-ball from ${ball.bowler}, with ${ball.batRuns} off the bat.` : `No-ball from ${ball.bowler}. Free hit coming up.`;
  if (ball.batRuns === 4) return `${ball.batter} finds the boundary for four.`;
  if (ball.batRuns === 6) return `${ball.batter} hits six.`;
  if (ball.batRuns === 0) return `Dot ball to ${ball.batter}.`;
  return `${ball.batter} adds ${ball.batRuns} ${ball.batRuns === 1 ? 'run' : 'runs'}.`;
}

// Append only. Existing stored rows refer to these positions. The wrapper
// keeps old JSON and raw-deflate records readable without rewriting history.
const fields = ('kind batRuns extras legal wicket runs innings game over delivery ball batter bowler score type matchId seq timestamp ' +
  'prediction inningsStart gameStart commentary ai overResult bucket battingTeam target wickets complete overs runRate ' +
  'overRuns deliveriesInOver striker nonStriker nextBatter freeHit previousInningsEnd commentarySource').split(' ');
const codes = new Map(fields.map((key, index) => [key, index.toString(36)]));
function pack(data) {
  const json = JSON.stringify([1, data], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [codes.get(k) ?? ':' + k, v]));
  });
  return deflateRawSync(json);
}

export function decodePayload(value) {
  const json = typeof value === 'string' ? value : inflateRawSync(Buffer.from(value)).toString('utf8');
  if (!json.startsWith('[1,')) return JSON.parse(json);
  return JSON.parse(json, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([k, v]) => [k.startsWith(':') ? k.slice(1) : fields[parseInt(k, 36)], v]));
  })[1];
}

export function readBall(row) {
  const ball = decodePayload(row.payload);
  if (ball.kind === 'no-ball' && ball.score?.complete && /free hit/i.test(row.ai_line || ball.commentary)) {
    return { ...ball, commentary: basicCommentary(ball), commentarySource: 'rules', ai: false };
  }
  return row.ai_line ? { ...ball, commentary: row.ai_line, ai: true } : ball;
}

export function leaderboard(db, id) {
  return db.prepare(`
    SELECT u.id AS userId, u.name, SUM(p.points) AS points, COUNT(*) AS predictions,
           SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct
    FROM predictions p JOIN users u ON u.id = p.user_id
    WHERE p.match_id = ? AND p.points IS NOT NULL
    GROUP BY u.id ORDER BY points DESC, correct DESC, MIN(p.created_at), u.id LIMIT 100
  `).all(id).map((entry, index) => ({ rank: index + 1, ...entry }));
}

export function reserveChatAttempt(db, userId, now = Date.now()) {
  return transaction(db, () => {
    const cutoff = now - 10_000;
    db.prepare('DELETE FROM chat_attempts WHERE created_at <= ?').run(cutoff);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM chat_attempts WHERE user_id = ?').get(userId);
    if (count >= 5) return false;
    db.prepare('INSERT INTO chat_attempts VALUES (?, ?)').run(userId, now);
    return true;
  });
}

export function savePrediction(db, id, userId, pick) {
  return transaction(db, () => {
    const { state } = matchState(db, id);
    const next = upcoming(state);
    if (pick.innings !== next.innings || pick.over !== next.over) return 'locked';
    const result = db.prepare(`
      INSERT INTO predictions (match_id, user_id, innings, over, bucket, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(id, userId, pick.innings, pick.over, pick.bucket, Date.now());
    return result.changes ? 'saved' : 'duplicate';
  });
}
