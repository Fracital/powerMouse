import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let realmMod;
let workerMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w30-reddit-wc-'));
	const entries = [
		['src/realm/mdnIndexedDbAndWorkers.ts', 'mdn.mjs'],
		['src/vdom/vdomWorker.ts', 'vdomWorker.mjs'],
	];
	await Promise.all(
		entries.map(([src, out]) =>
			esbuild.build({
				entryPoints: [path.join(REPO_ROOT, src)],
				bundle: true,
				format: 'esm',
				platform: 'node',
				outfile: path.join(tmpDir, out),
				logLevel: 'silent',
			}),
		),
	);
	[realmMod, workerMod] = await Promise.all(
		entries.map(
			([, out]) => import(pathToFileURL(path.join(tmpDir, out)).href),
		),
	);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w30 Reddit VirtualWorker MessageChannel & OffscreenCanvas drawImage', () => {
	test('VirtualWorker provides in-realm MessageChannel and MessagePort ping-pong', async () => {
		const workerCode = `
			const ch = new MessageChannel();
			ch.port1.postMessage({ queued: true });
			ch.port2.onmessage = (ev) => {
				if (ev.data && ev.data.queued) {
					ch.port2.postMessage({ ack: 'queued-ok' });
				} else if (ev.data && ev.data.ping) {
					ch.port2.postMessage({ pong: ev.data.ping * 2 });
				}
			};
			ch.port1.onmessage = (ev) => {
				self.postMessage(ev.data);
			};
			ch.port1.postMessage({ ping: 21 });
		`;
		const received = [];
		const worker = new realmMod.VirtualWorker(
			'https://www.google.com/recaptcha/enterprise/webworker.js',
			{
				origin: 'https://www.google.com',
				scriptSource: workerCode,
			},
		);
		const errors = [];
		worker.addEventListener('error', (ev) => {
			errors.push(ev.message || String(ev));
		});
		worker.addEventListener('message', (ev) => {
			received.push(ev.data);
		});
		await new Promise((r) => setTimeout(r, 120));
		worker.terminate();

		assert.deepEqual(errors, []);
		assert.ok(
			received.some((m) => m && m.ack === 'queued-ok'),
			`expected queued-ok in ${JSON.stringify(received)}`,
		);
		assert.ok(
			received.some((m) => m && m.pong === 42),
			`expected pong: 42 in ${JSON.stringify(received)}`,
		);
	});

	test('MessagePort constructor throws Illegal constructor inside VirtualWorker', async () => {
		const workerCode = `
			let threw = false;
			try { new MessagePort(); } catch (e) { threw = e instanceof TypeError; }
			self.postMessage({ threw, hasChannel: typeof MessageChannel === 'function' });
		`;
		let result = null;
		const worker = new realmMod.VirtualWorker('https://example.com/w.js', {
			origin: 'https://example.com',
			scriptSource: workerCode,
		});
		worker.addEventListener('message', (ev) => {
			result = ev.data;
		});
		await new Promise((r) => setTimeout(r, 100));
		worker.terminate();
		assert.deepEqual(result, { threw: true, hasChannel: true });
	});

	test('native drawImage wrapper skips virtual DOM elements without native backing', () => {
		const origOffscreen = globalThis.OffscreenCanvas;
		const calls = [];
		globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
			constructor(w, h) {
				this.width = w;
				this.height = h;
			}
			getContext() {
				return {
					drawImage(src, ...rest) {
						calls.push([src, ...rest]);
					},
				};
			}
		};
		try {
			const rt = new workerMod.VdomWorkerRuntime(() => {}, {
				useWireProtocol: false,
				useWireFetch: false,
				fetchResource: async () => '',
			});
			try {
				rt.handleMessage({
					type: 'INIT',
					tabId: 'w30-drawimage',
					url: 'https://www.reddit.com/',
					viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
				});
				rt.handleMessage({
					type: 'LOAD_HTML',
					url: 'https://www.reddit.com/',
					html: '<!doctype html><html><body></body></html>',
				});
				const g = rt.realm.globalThis;
				const osc = new g.OffscreenCanvas(64, 64);
				const ctx = osc.getContext('2d');
				const img = g.document.createElement('img');
				const canvas = g.document.createElement('canvas');
				const video = g.document.createElement('video');
				const svg = g.document.createElement('svg');
				const div = g.document.createElement('div');
				assert.doesNotThrow(() => {
					ctx.drawImage(img, 0, 0);
					ctx.drawImage(canvas, 0, 0);
					ctx.drawImage(video, 0, 0);
					ctx.drawImage(svg, 0, 0);
					ctx.drawImage(div, 0, 0);
				});
				assert.equal(calls.length, 0);

				const fakeBmp = { width: 16, height: 16 };
				img._imageBitmap = fakeBmp;
				ctx.drawImage(img, 2, 3);
				assert.equal(calls.length, 1);
				assert.equal(calls[0][0], fakeBmp);
				assert.equal(calls[0][1], 2);
				assert.equal(calls[0][2], 3);
			} finally {
				rt.dispose?.();
			}
		} finally {
			globalThis.OffscreenCanvas = origOffscreen;
		}
	});
});
