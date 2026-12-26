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
    const evaluate = async expression => (await command('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result.value;
    const key = async (key, windowsVirtualKeyCode, text) => {
      await command('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode, text }, sessionId);
      await command('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode }, sessionId);
    };
    if (fixture === 'runtime.browser.html') {
      await command('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
      assert.ok(await evaluate(`(() => {
        const card = document.activeElement.closest('article');
        if (!card || card.scrollWidth > card.clientWidth) return false;
        card.querySelector('.psh-summary-toggle').focus();
        return document.activeElement.textContent === 'Show original';
      })()`));
      await key('Enter', 13, '\r');
      assert.equal(await evaluate('document.activeElement.textContent'), 'Show summary');
      await key(' ', 32, ' ');
      assert.equal(await evaluate('document.activeElement.textContent'), 'Show original');
    } else if (fixture === 'corpus.browser.html') {
      for (const width of [320, 390]) {
        await command('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
        assert.equal(await evaluate(`(() => {
          const card = document.querySelector('#card');
          card.style.width = '100%';
          return innerWidth === ${width} && card.scrollWidth <= card.clientWidth &&
            parseFloat(getComputedStyle(card.querySelector('summary')).minHeight) >= 44;
        })()`), true, `narrow linked choices at ${width}px`);
      }
      assert.equal(await evaluate('document.activeElement.tagName'), 'SUMMARY');
      await key(' ', 32, ' ');
      assert.equal(await evaluate('document.querySelector("details").open'), true);
      await key('Enter', 13, '\r');
      assert.equal(await evaluate('document.querySelector("details").open'), false);
      await key('Tab', 9);
      assert.equal(await evaluate('document.activeElement.matches("summary a")'), true);
      assert.equal(await evaluate('getComputedStyle(document.activeElement).outlineWidth'), '2px');
      await key('Enter', 13, '\r');
      assert.equal(await evaluate('document.querySelector("details").dataset.activated'), 'yes');
      assert.equal(await evaluate('document.querySelector("details").open'), false);
      await evaluate('actionKeyboardFixture()');
      const { nodes } = await command('Accessibility.getFullAXTree', {}, sessionId);
      assert.ok(nodes.some(n => n.name?.value === '2 actions' && n.role?.value === 'DisclosureTriangle'));
      assert.equal(await evaluate('document.activeElement.matches("summary.psh-action-choice")'), true);
      assert.equal(await evaluate('getComputedStyle(document.activeElement).outlineWidth'), '2px');
      assert.ok(await evaluate('document.activeElement.getBoundingClientRect().height >= 44'));
      await key(' ', 32, ' ');
      assert.equal(await evaluate('document.querySelector("details").open'), true);
      await key('Enter', 13, '\r');
      assert.equal(await evaluate('document.querySelector("details").open'), false);
    }
    await command('Target.closeTarget', { targetId });
    console.log(`${fixture}: PASS`);
  }
} finally {
  browser.kill();
  await closed;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
