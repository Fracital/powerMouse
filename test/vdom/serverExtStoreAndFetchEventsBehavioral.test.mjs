import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server extensions store: mimeOf', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/store.ts',
		'extStore',
	);
	try {
		assert.equal(mod.mimeOf('popup.html'), 'text/html; charset=utf-8');
		assert.equal(mod.mimeOf('APP.JS'), 'text/javascript; charset=utf-8');
		assert.equal(mod.mimeOf('dir/styles.css'), 'text/css; charset=utf-8');
		assert.equal(mod.mimeOf('icon.svg'), 'image/svg+xml');
		assert.equal(mod.mimeOf('mod.wasm'), 'application/wasm');
		assert.equal(mod.mimeOf('dir.with.dot/noext'), 'application/octet-stream');
		assert.equal(mod.mimeOf('trailing.'), 'application/octet-stream');
		assert.equal(mod.mimeOf('file.unknown'), 'application/octet-stream');
	} finally {
		cleanup();
	}
});

test('server extensions fetchEvents: workerOf and FetchEvents dispatch', async () => {
	const prevBC = globalThis.BroadcastChannel;
	const channels = new Map();
	class FakeBroadcastChannel {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			let list = channels.get(name);
			if (!list) channels.set(name, (list = new Set()));
			list.add(this);
		}
		postMessage(data) {
			const list = channels.get(this.name);
			if (!list) return;
			for (const peer of list) {
				if (peer === this) continue;
				queueMicrotask(() => peer.onmessage?.({ data }));
			}
		}
		close() {
			channels.get(this.name)?.delete(this);
		}
	}
	globalThis.BroadcastChannel = FakeBroadcastChannel;

	const { mod, cleanup } = await loadModule(
		'src/server/extensions/fetchEvents.ts',
		'fetchEvents',
	);
	try {
		const id = 'a'.repeat(32);
		const origin = `https://${id}.invalid`;
		const registry = {
			get: (extId) =>
				extId === id
					? {
							record: {
								enabled: true,
								manifest: { background: { service_worker: 'sw.js' } },
							},
						}
					: undefined,
		};
		assert.equal(
			mod.workerOf(registry, new URL(`${origin}/popup.html`), true, null),
			id,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(`${origin.replace('https:', 'http:')}/popup.html`),
				true,
				null,
			),
			null,
		);
		assert.equal(
			mod.workerOf(registry, new URL('https://example.com/page'), true, null),
			null,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(`${origin}/api.json`),
				false,
				new URL('https://other.example/page'),
			),
			null,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(`${origin}/api.json`),
				false,
				new URL(`${origin}/popup.html`),
			),
			id,
		);

		const fe = new mod.FetchEvents();
		await fe.register('ctx1', 'ch1', id, true);

		const req = {
			url: `${origin}/data.json`,
			method: 'GET',
			headers: [],
			body: null,
			mode: 'cors',
			credentials: 'same-origin',
			cache: 'default',
			redirect: 'follow',
			referrer: '',
			referrerPolicy: '',
			integrity: '',
			keepalive: false,
			destination: '',
		};
		const dispatchPromise = fe.dispatch('ch1', id, req, 'c1', 'c1');
		await new Promise((resolve) => setTimeout(resolve, 10));
		const activeName = [...channels.keys()].find(
			(k) => k.endsWith(`|${id}`) && k.includes('ch1'),
		);
		assert.ok(activeName);
		const peer = new FakeBroadcastChannel(activeName);
		peer.onmessage = ({ data }) => {
			if (data?.t !== 'fetch') return;
			peer.postMessage({ t: 'fetch-r', id: data.id, ctx: 'ctx1', take: true });
			peer.postMessage({
				t: 'fetch-r',
				id: data.id,
				ctx: 'ctx1',
				take: false,
				answer: {
					status: 200,
					statusText: 'OK',
					headers: [['content-type', 'application/json']],
					body: new TextEncoder().encode('{"ok":true}').buffer,
				},
			});
		};
		// Wait briefly? No, first dispatch already posted before peer joined; test via forget + second dispatch
		fe.forget(id);
		assert.equal(await dispatchPromise, null);

		await fe.register('ctx1', 'ch1', id, true);
		const p2 = fe.dispatch('ch1', id, req, 'c1', 'c1');
		const res = await p2;
		assert.ok(res);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true });
		peer.close();
		fe.forget(id);
	} finally {
		globalThis.BroadcastChannel = prevBC;
		cleanup();
	}
});
