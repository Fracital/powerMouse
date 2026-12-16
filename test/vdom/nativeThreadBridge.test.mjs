import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	launchStompBrowser,
	resolveDriverBinary,
} from '../../dist/stomp-driver.mjs';
import {
	decodeNativeBody,
	getNativeHolyWispRuntime,
	getNativeStats,
	hasNativeBridge,
	nativeBatchFetch,
	nativeFetch,
} from '../../src/controller/nativeBridge.ts';

function hasLiveDriver() {
	try {
		const bin = resolveDriverBinary({ autoBuild: true });
		if (!existsSync(bin)) return false;
		const help = execFileSync(bin, ['--help'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return help.includes('--driver') && help.includes('--enable-native-bridge');
	} catch {
		return false;
	}
}

describe('nativeBridge TypeScript client', () => {
	it('falls back cleanly with zero overhead when __stompNative is absent', async () => {
		const prev = globalThis.__stompNative;
		delete globalThis.__stompNative;
		try {
			assert.equal(hasNativeBridge(), false);
			assert.equal(await getNativeStats(), null);
			assert.equal(await getNativeHolyWispRuntime(), null);
			assert.equal(await nativeFetch('http://127.0.0.1:8080/'), null);
			assert.equal(
				await nativeBatchFetch([{ url: 'http://127.0.0.1:8080/' }]),
				null,
			);
		} finally {
			if (prev !== undefined) globalThis.__stompNative = prev;
		}
	});

	it('decodes base64 bodies accurately', () => {
		assert.deepEqual(decodeNativeBody(''), new Uint8Array(0));
		const hello = decodeNativeBody(
			Buffer.from('hello stomp').toString('base64'),
		);
		assert.equal(new TextDecoder().decode(hello), 'hello stomp');
		const bin = decodeNativeBody(
			Buffer.from([0, 1, 127, 128, 255]).toString('base64'),
		);
		assert.deepEqual(Array.from(bin), [0, 1, 127, 128, 255]);
	});

	it('forwards calls and normalizes responses with a mocked __stompNative', async () => {
		const prev = globalThis.__stompNative;
		const calls = [];
		globalThis.__stompNative = {
			version: '1.0',
			async stats() {
				calls.push({ op: 'stats' });
				return {
					threads: 4,
					active: 1,
					queued: 2,
					completed: 10,
					failed: 0,
					rssKb: 42000,
					uptimeMs: 1234,
				};
			},
			async runtime() {
				calls.push({ op: 'runtime' });
				return { wsUrl: 'ws://127.0.0.1:6001/', pid: 999 };
			},
			async fetch(req) {
				calls.push({ op: 'fetch', req });
				return {
					ok: true,
					status: 200,
					finalUrl: req.url,
					contentType: 'text/plain',
					headers: { 'content-type': 'text/plain' },
					bodyBase64: Buffer.from('pong').toString('base64'),
					elapsedMs: 1.5,
					workerTid: 1001,
					error: null,
				};
			},
			async batchFetch(reqs) {
				calls.push({ op: 'batchFetch', reqs });
				return reqs.map((req, idx) => ({
					ok: true,
					status: 200,
					finalUrl: req.url,
					contentType: 'application/json',
					headers: { 'content-type': 'application/json' },
					bodyBase64: Buffer.from(JSON.stringify({ idx })).toString('base64'),
					elapsedMs: 2.0,
					workerTid: 1001 + idx,
					error: null,
				}));
			},
		};

		try {
			assert.equal(hasNativeBridge(), true);

			const stats = await getNativeStats();
			assert.deepEqual(stats, {
				threads: 4,
				active: 1,
				queued: 2,
				completed: 10,
				failed: 0,
				rssKb: 42000,
				uptimeMs: 1234,
			});

			const rt = await getNativeHolyWispRuntime();
			assert.deepEqual(rt, { wsUrl: 'ws://127.0.0.1:6001/', pid: 999 });

			const single = await nativeFetch('http://127.0.0.1:9999/ping', {
				method: 'POST',
				headers: { 'X-Test': 'yes' },
				body: 'payload-text',
				timeoutMs: 5000,
			});
			assert.ok(single);
			assert.equal(single.ok, true);
			assert.equal(single.status, 200);
			assert.equal(
				new TextDecoder().decode(decodeNativeBody(single.bodyBase64)),
				'pong',
			);
			const fetchCall = calls.find((c) => c.op === 'fetch');
			assert.equal(fetchCall.req.method, 'POST');
			assert.equal(fetchCall.req.headers['X-Test'], 'yes');
			assert.equal(
				Buffer.from(fetchCall.req.bodyBase64, 'base64').toString('utf8'),
				'payload-text',
			);
			assert.equal(fetchCall.req.timeoutMs, 5000);

			const batch = await nativeBatchFetch([
				{ url: 'http://127.0.0.1:9999/a' },
				{
					url: 'http://127.0.0.1:9999/b',
					method: 'PUT',
					body: new Uint8Array([1, 2, 3]),
				},
			]);
			assert.ok(Array.isArray(batch));
			assert.equal(batch.length, 2);
			assert.equal(batch[0].finalUrl, 'http://127.0.0.1:9999/a');
			assert.equal(batch[1].finalUrl, 'http://127.0.0.1:9999/b');
			const batchCall = calls.find((c) => c.op === 'batchFetch');
			assert.equal(batchCall.reqs[1].bodyBase64, 'AQID');
		} finally {
			if (prev !== undefined) globalThis.__stompNative = prev;
			else delete globalThis.__stompNative;
		}
	});
});

describe('stomp-webview native pthread bridge E2E', () => {
	it(
		'executes stats(), runtime(), fetch(), and concurrent batchFetch() on OS pthreads',
		{ skip: !hasLiveDriver() },
		async () => {
			const server = createServer((req, res) => {
				const url = new URL(req.url || '/', 'http://127.0.0.1');
				if (url.pathname === '/') {
					res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
					res.end(
						'<!doctype html><html><head><title>Native Bridge E2E</title></head><body>ok</body></html>',
					);
					return;
				}
				if (url.pathname === '/echo') {
					const chunks = [];
					req.on('data', (c) => chunks.push(c));
					req.on('end', () => {
						const bodyText = Buffer.concat(chunks).toString('utf8');
						res.writeHead(200, {
							'content-type': 'application/json',
							'x-stomp-echo': '1',
						});
						res.end(
							JSON.stringify({
								method: req.method,
								header: req.headers['x-stomp-test'] || null,
								body: bodyText,
							}),
						);
					});
					return;
				}
				if (url.pathname === '/work') {
					const id = Number(url.searchParams.get('id') || '0');
					const delay = Number(url.searchParams.get('delay') || '30');
					setTimeout(() => {
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(JSON.stringify({ id, ok: true }));
					}, delay);
					return;
				}
				res.writeHead(404, { 'content-type': 'text/plain' });
				res.end('not found');
			});

			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
			const addr = server.address();
			const baseUrl = `http://127.0.0.1:${addr.port}`;

			const tempRuntimeDir = mkdtempSync(join(tmpdir(), 'stomp-rt-'));
			const holyDir = join(tempRuntimeDir, 'holywisp');
			mkdirSync(holyDir, { recursive: true });
			const manifest = {
				wsUrl: 'ws://127.0.0.1:49152/',
				version: 'test-native-rt',
			};
			writeFileSync(
				join(holyDir, 'runtime.json'),
				JSON.stringify(manifest),
				'utf8',
			);

			const prevXdg = process.env.XDG_RUNTIME_DIR;
			process.env.XDG_RUNTIME_DIR = tempRuntimeDir;

			let browser;
			try {
				browser = await launchStompBrowser({
					headless: true,
					width: 800,
					height: 600,
				});
				const page = await browser.newPage();
				await page.goto(`${baseUrl}/`);
				assert.equal(await page.title(), 'Native Bridge E2E');

				const bridgeMeta = await page.evaluate(() => {
					const desc = Object.getOwnPropertyDescriptor(window, '__stompNative');
					return {
						exists: Boolean(window.__stompNative),
						version: window.__stompNative?.version ?? null,
						writable: desc?.writable ?? true,
						configurable: desc?.configurable ?? true,
					};
				});
				assert.equal(bridgeMeta.exists, true);
				assert.equal(bridgeMeta.version, '1.0');
				assert.equal(bridgeMeta.writable, false);
				assert.equal(bridgeMeta.configurable, false);

				const initialStats = await page.evaluate(() =>
					window.__stompNative.stats(),
				);
				assert.ok(
					initialStats.threads >= 2,
					`Expected threads >= 2, got ${JSON.stringify(initialStats)}`,
				);
				assert.ok(initialStats.rssKb > 0);
				assert.ok(initialStats.uptimeMs >= 0);

				const rt = await page.evaluate(() => window.__stompNative.runtime());
				assert.deepEqual(rt, manifest);

				const singleRes = await page.evaluate(
					({ url, bodyBase64 }) =>
						window.__stompNative.fetch({
							url,
							method: 'POST',
							headers: { 'X-Stomp-Test': 'native-pthread' },
							bodyBase64,
							timeoutMs: 5000,
						}),
					{
						url: `${baseUrl}/echo`,
						bodyBase64: Buffer.from('hello-from-webview').toString('base64'),
					},
				);
				assert.equal(singleRes.ok, true);
				assert.equal(singleRes.status, 200);
				assert.equal(singleRes.error, null);
				assert.ok(singleRes.workerTid > 0);
				assert.equal(singleRes.headers['x-stomp-echo'], '1');
				const echoJson = JSON.parse(
					Buffer.from(singleRes.bodyBase64, 'base64').toString('utf8'),
				);
				assert.deepEqual(echoJson, {
					method: 'POST',
					header: 'native-pthread',
					body: 'hello-from-webview',
				});

				const batchCount = 6;
				const batchUrls = Array.from({ length: batchCount }, (_, idx) => ({
					url: `${baseUrl}/work?id=${idx}&delay=40`,
				}));
				const batchRes = await page.evaluate(
					(reqs) => window.__stompNative.batchFetch(reqs),
					batchUrls,
				);
				assert.equal(batchRes.length, batchCount);
				for (let i = 0; i < batchCount; i++) {
					assert.equal(batchRes[i].ok, true);
					assert.equal(batchRes[i].status, 200);
					assert.ok(batchRes[i].workerTid > 0);
					const parsed = JSON.parse(
						Buffer.from(batchRes[i].bodyBase64, 'base64').toString('utf8'),
					);
					assert.deepEqual(parsed, { id: i, ok: true });
				}

				const finalStats = await page.evaluate(() =>
					window.__stompNative.stats(),
				);
				assert.ok(
					finalStats.completed >= batchCount + 2,
					`Expected completed >= ${batchCount + 2}, got ${JSON.stringify(finalStats)}`,
				);
				assert.equal(finalStats.failed, 0);

				const png = await page.screenshot();
				assert.ok(png instanceof Uint8Array);
				assert.ok(png.byteLength > 100);
				assert.equal(png[0], 0x89);
				assert.equal(png[1], 0x50);
				assert.equal(png[2], 0x4e);
				assert.equal(png[3], 0x47);

				await page.close();
			} finally {
				if (prevXdg !== undefined) process.env.XDG_RUNTIME_DIR = prevXdg;
				else delete process.env.XDG_RUNTIME_DIR;
				if (browser) await browser.close();
				server.close();
				rmSync(tempRuntimeDir, { recursive: true, force: true });
			}
		},
	);
});
