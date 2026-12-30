import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w391-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('VirtualWorker postMessage round-trip and terminate', async () => {
	const { mod, cleanup } = await loadIdb();
	try {
		let terminated = false;
		const worker = new mod.VirtualWorker('https://w.example/worker.js', {
			origin: 'https://w.example',
			executor: (ctx) => {
				ctx.onMessage((msg) => {
					ctx.postMessage({ echo: msg });
				});
				return {
					terminate: () => {
						terminated = true;
					},
				};
			},
		});

		const received = await new Promise((resolve) => {
			worker.onmessage = (ev) => resolve(ev.data);
			worker.postMessage({ n: 42 });
		});
		assert.deepEqual(received, { echo: { n: 42 } });

		worker.terminate();
		assert.equal(terminated, true);
	} finally {
		await cleanup();
	}
});

test('VirtualSharedWorker shares instance within origin and isolates across origins', async () => {
	const { mod, cleanup } = await loadIdb();
	try {
		const registry = new mod.SharedWorkerRegistry();
		const spawns = [];
		const executor = (ctx) => {
			spawns.push(ctx.origin);
			return { terminate: () => {} };
		};

		const sw1 = new mod.VirtualSharedWorker('https://a.example/sw.js', {
			origin: 'https://a.example',
			name: 'shared',
			registry,
			executor,
		});
		const sw2 = new mod.VirtualSharedWorker('https://a.example/sw.js', {
			origin: 'https://a.example',
			name: 'shared',
			registry,
			executor,
		});
		const swOther = new mod.VirtualSharedWorker('https://b.example/sw.js', {
			origin: 'https://b.example',
			name: 'shared',
			registry,
			executor,
		});

		assert.ok(sw1.port && sw2.port && swOther.port);
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.deepEqual(spawns, ['https://a.example', 'https://b.example']);
	} finally {
		await cleanup();
	}
});
