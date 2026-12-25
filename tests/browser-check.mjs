// Optional real-DOM/IndexedDB checks using a local Chromium executable; no world or network.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

await mkdir('dist', { recursive: true });
const profile = await mkdtemp(resolve('dist/browser-'));
const browser = spawn(process.env.CHROMIUM || 'chromium', [
  '--headless', '--disable-gpu', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--no-first-run', '--allow-file-access-from-files',
  '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${profile}`, '--remote-debugging-pipe'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const closed = new Promise(resolve => browser.once('close', resolve));
const spawned = new Promise((resolve, reject) => { browser.once('spawn', resolve); browser.once('error', reject); });
browser.stdio[3].on('error', () => {}); // A browser crash is reported by the command deadline.
let id = 0;
let buffer = '';
const pending = new Map();
function command(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    const timeout = setTimeout(() => { pending.delete(requestId); reject(new Error(`Browser timeout: ${method}`)); }, 5000);
    pending.set(requestId, response => { clearTimeout(timeout); response.error ? reject(new Error(response.error.message)) : resolve(response.result); });
    browser.stdio[3].write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0');
  });
}
browser.stdio[4].setEncoding('utf8');
browser.stdio[4].on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\0')) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
});
try {
  await spawned;
  for (const fixture of ['content.browser.html', 'corpus.browser.html', 'sharing.browser.html', 'runtime.browser.html', 'jobs.browser.html', 'library.browser.html']) {
    const { targetId } = await command('Target.createTarget', { url: pathToFileURL(resolve('tests', fixture)).href });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    let result;
    for (let attempt = 0; attempt < 240; attempt++) {
      const evaluated = await command('Runtime.evaluate', { expression: 'document.querySelector("#result")?.textContent', returnByValue: true }, sessionId);
      result = evaluated.result.value;
      if (result && result !== 'RUNNING') break;
      await delay(50);
    }
    assert.equal(result, 'PASS', `${fixture}: ${result}`);
    await command('Target.closeTarget', { targetId });
    console.log(`${fixture}: PASS`);
  }
} finally {
  browser.kill();
  await closed;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
