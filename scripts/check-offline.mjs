// Optional browser regression check. Run with Playwright available locally.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ channel: 'chromium' });
try {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const arrivals = [];
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const event = JSON.parse(payload);
    if (event.type === 'ball') arrivals.push(event.seq);
  }));
  const live = () => page.waitForSelector('#connection[data-state=live]');
  await page.goto(process.argv[2] ?? 'http://127.0.0.1:8788/');
  await live();
  await page.waitForFunction(() => navigator.serviceWorker.controller && document.querySelector('#feed li:not(.empty)'));
  await page.waitForTimeout(3500);
  const cursor = arrivals.at(-1);
  assert.ok(cursor);
  await context.setOffline(true);
  await page.waitForFunction(() => document.querySelector('#connection').textContent !== 'Live', null, { timeout: 8000 });
  await page.waitForTimeout(15000);
  await context.setOffline(false);
  await live();
  const replay = arrivals.filter(n => n > cursor);
  assert.ok(replay.length >= 5 && replay.every((seq, i) => seq === cursor + i + 1));
  await page.waitForTimeout(500);
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#connection').textContent === 'Offline');
  assert.match(await page.innerText('#score'), /\d+\/\d+/);
  await context.setOffline(false);
  await live();
  console.log('Caught up after 15 seconds offline', replay);
} finally {
  await browser.close();
}
