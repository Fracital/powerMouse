import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
	launchPersistentContext,
	launchStompBrowser,
	resolveDriverBinary,
	StompBrowser,
	stompChromium,
	StompContext,
	StompPage,
} from '../../dist/stomp-driver.mjs';

function hasLiveDriver() {
	try {
		const bin = resolveDriverBinary({ autoBuild: true });
		if (!existsSync(bin)) return false;
		const help = execFileSync(bin, ['--help'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return help.includes('--driver');
	} catch {
		return false;
	}
}

describe('stompDriver SDK', () => {
	it('exports Playwright-compatible driver classes and helpers', async () => {
		assert.equal(typeof launchStompBrowser, 'function');
		assert.equal(typeof launchPersistentContext, 'function');
		assert.equal(typeof StompBrowser, 'function');
		assert.equal(typeof StompContext, 'function');
		assert.equal(typeof StompPage, 'function');
		assert.equal(typeof stompChromium.launch, 'function');
		assert.equal(typeof stompChromium.launchPersistentContext, 'function');
		assert.equal(typeof stompChromium.connect, 'function');
		assert.equal(typeof stompChromium.launchServer, 'function');

		const srv = await stompChromium.launchServer();
		assert.equal(typeof srv.wsEndpoint(), 'string');
		await srv.close();
	});

	it(
		'drives live stomp-webview --driver end-to-end',
		{ skip: !hasLiveDriver() },
		async () => {
			const browser = await launchStompBrowser({
				headless: true,
				width: 800,
				height: 600,
			});
			assert.equal(browser.isConnected(), true);
			assert.match(browser.version(), /stomp-webview/);

			try {
				const page = await browser.newPage();
				assert.equal(page.isClosed(), false);

				const consoleMessages = [];
				page.on('console', (msg) => {
					consoleMessages.push({
						level: msg.type(),
						text: msg.text(),
					});
				});

				const html = `<!doctype html>
<html>
<head><title>Stomp Driver Test</title></head>
<body>
  <input id="name" type="text" value="" />
  <button id="go" type="button">Go</button>
  <div id="out">initial</div>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      const val = document.getElementById('name').value;
      document.getElementById('out').textContent = 'hello ' + val;
      console.log('driver-clicked:' + val);
    });
  </script>
</body>
</html>`;

				await page.goto(
					`data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
				);
				assert.equal(await page.title(), 'Stomp Driver Test');
				assert.ok(page.url().startsWith('data:text/html'));
				assert.equal(page.frames().length, 1);
				assert.equal(page.mainFrame().url(), page.url());

				await page.waitForSelector('#name');
				await page.fill('#name', 'stomp');
				await page.click('#go');

				const outText = await page.waitForFunction(() => {
					const text = document.getElementById('out')?.textContent;
					return text === 'hello stomp' ? text : null;
				});
				assert.equal(outText, 'hello stomp');

				const evalResult = await page.evaluate(
					(prefix) =>
						`${prefix}:${document.getElementById('out')?.textContent}`,
					'ok',
				);
				assert.equal(evalResult, 'ok:hello stomp');

				const loc = page.locator('#out');
				assert.equal(await loc.count(), 1);
				assert.equal(await loc.textContent(), 'hello stomp');
				assert.equal(await loc.isVisible(), true);

				const fullHtml = await page.content();
				assert.ok(fullHtml.includes('hello stomp'));

				await page.setViewportSize({ width: 640, height: 480 });
				assert.deepEqual(page.viewportSize(), { width: 640, height: 480 });

				const png = await page.screenshot();
				assert.ok(png instanceof Uint8Array);
				assert.ok(png.byteLength > 100);
				// PNG magic bytes: 89 50 4E 47
				assert.equal(png[0], 0x89);
				assert.equal(png[1], 0x50);
				assert.equal(png[2], 0x4e);
				assert.equal(png[3], 0x47);

				assert.ok(
					consoleMessages.some((m) => m.text.includes('driver-clicked:stomp')),
					`Expected console event, got: ${JSON.stringify(consoleMessages)}`,
				);

				await page.close();
				assert.equal(page.isClosed(), true);
			} finally {
				await browser.close();
				assert.equal(browser.isConnected(), false);
				assert.equal(browser.contexts().length, 0);
			}
		},
	);

	it('playwright-core is removed from node_modules', () => {
		const pwDir = resolve('node_modules/playwright-core');
		assert.equal(existsSync(pwDir), false);
	});
});
