// Give the network time to drain each burst. Snapshot membership at enqueue
// time so a socket finishing replay cannot receive the same delivery twice.
export function makeFanout(ready, keepAlive, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  let pending;
  function send(socket, message) {
    try {
      if (socket.readyState !== 1) ready.delete(socket);
      else if (socket.bufferedAmount > 1024 * 1024) socket.close(1013, 'Reconnect to replay');
      else socket.send(message);
    } catch {
      ready.delete(socket);
    }
  }
  return (message, pace) => {
    if (!ready.size) return;
    const sockets = [...ready];
    const group = pace ? Math.max(4, Math.ceil(sockets.length / 12)) : sockets.length;
    async function flush() {
      for (let i = 0; i < sockets.length; i += group) {
        if (i) await pause(12);
        for (let j = i; j < Math.min(i + group, sockets.length); j++) send(sockets[j], message);
      }
    }
    // A leaderboard or subsequent ball must never overtake the prior ball.
    const job = pending ? pending.then(flush, flush) : flush();
    pending = job;
    keepAlive(job.finally(() => { if (pending === job) pending = null; }));
  };
}
