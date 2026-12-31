import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w445-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('RealmEnvironment gates WebSocket, WebTransport, and EventSource with CSP and closes on dispose', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const closed = [];
		const env = new mod.RealmEnvironment({
			url: 'https://app.example/',
			csp: "connect-src 'self' wss://app.example",
			network: {
				WebSocket: class {
					constructor(url) {
						this.url = url;
					}
					close() {
						closed.push(['ws', this.url]);
					}
				},
				WebTransport: class {
					constructor(url) {
						this.url = url;
					}
					close() {
						closed.push(['wt', this.url]);
					}
				},
				EventSource: class {
					constructor(url) {
						this.url = url;
					}
					close() {
						closed.push(['es', this.url]);
					}
				},
			},
		});

		const ws = env.createWebSocket('wss://app.example/sock');
		const wt = env.createWebTransport('https://app.example/wt');
		const es = env.createEventSource('/events');
		assert.equal(ws.url, 'wss://app.example/sock');
		assert.equal(wt.url, 'https://app.example/wt');
		assert.equal(es.url, 'https://app.example/events');

		assert.throws(
			() => env.createWebSocket('wss://evil.example/sock'),
			/Blocked by virtual CSP/,
		);
		assert.throws(
			() => env.createWebTransport('https://evil.example/wt'),
			/Blocked by virtual CSP/,
		);
		assert.throws(
			() => env.createEventSource('https://evil.example/events'),
			/Blocked by virtual CSP/,
		);

		env.dispose();
		assert.equal(closed.length, 3);
		assert.throws(() => env.createWebSocket('wss://app.example/x'), /disposed/);
		assert.throws(
			() => env.createWebTransport('https://app.example/x'),
			/disposed/,
		);
		assert.throws(() => env.createEventSource('/x'), /disposed/);
	} finally {
		await cleanup();
	}
});
