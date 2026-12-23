import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readBall } from './store.js';

const size = 256;
const cache = new WeakMap();

// Store only immutable history. A partial or missing block always falls
// back to the original rows, which remain the source of truth.
export function buildBlock(db, id, latest) {
  const first = (db.prepare('SELECT MAX(first_seq) AS n FROM replay_blocks WHERE match_id=?').get(id).n ?? 1-size) + size;
  if (first + size - 1 > latest - size) return false;
  const rows = db.prepare('SELECT seq,payload,ai_line FROM balls WHERE match_id=? AND seq>=? ORDER BY seq LIMIT 256').all(id,first);
  if (rows.length !== size || rows.some((r,i) => r.seq !== first+i)) return false;
  const data = rows.map(row=>JSON.stringify(readBall(row))).join('\n');
  db.prepare('INSERT OR IGNORE INTO replay_blocks VALUES (?,?,?)').run(id,first,deflateRawSync(data,{level:1}));
  return true;
}

export function replayPage(db, id, since, through) {
  const first = Math.floor(since / size) * size + 1;
  const end = Math.min(through, first+size-1);
  if (db.edge && through >= first+size*2-1) {
    if (!cache.has(db)) cache.set(db, new Map());
    const pages = cache.get(db);
    const key = id + ':' + first;
    let lines = pages.get(key);
    if (!lines) {
      const row = db.prepare('SELECT frames FROM replay_blocks WHERE match_id=? AND first_seq=?').get(id,first);
      if (row) {
        lines = inflateRawSync(Buffer.from(row.frames)).toString().split('\n');
        if (pages.size >= 4) pages.delete(pages.keys().next().value);
        pages.set(key,lines);
      }
    }
    if (lines) return lines.slice(since+1-first,end+1-first).map((line,i)=>[since+1+i,line]);
  }
  return db.prepare('SELECT seq,payload,ai_line FROM balls WHERE match_id=? AND seq>? AND seq<=? ORDER BY seq')
    .all(id,since,end).map(row=>[row.seq,JSON.stringify(readBall(row))]);
}

// Workers does not document bufferedAmount. Pace by bytes and allow other
// requests and alarms to run between chunks without changing the protocol.
export async function sendPage(socket, page, since, active = () => true) {
  let bytes = 0;
  for (const [seq,text] of page) {
    if (socket.readyState !== 1 || !active()) throw new Error('Replay disconnected');
    if (seq !== since+1) throw new Error('Replay gap');
    socket.send(text);
    since = seq;
    bytes += Buffer.byteLength(text);
    if (bytes >= 32768) {
      await new Promise(resolve=>setTimeout(resolve,12));
      bytes = 0;
    }
  }
  return since;
}
