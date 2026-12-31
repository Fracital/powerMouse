import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOfflineWorker() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/offline/worker.mjs')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('demo/offline/worker.mjs sets up SW globals, lifecycle events, asset fetch proxy, clients registry, and fetch dispatch', async (t) => {
	const listeners = new Map();
	const posted = [];
	const origSelf = globalThis.self;
	const origFetch = globalThis.fetch;
	const origSyncFrozen = globalThis.__stompSyncFrozen;

	const fakeSelf = {
		name: JSON.stringify({
			origin: 'https://offline.example',
			scope: '/stomp/',
			query: '',
		}),
		fetch: async (input) => new Response(`native:${input}`, { status: 200 }),
		postMessage(msg) {
			posted.push(msg);
		},
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		},
		dispatchEvent(event) {
			let stopped = false;
			event.stopImmediatePropagation = () => {
				stopped = true;
			};
			for (const fn of [...(listeners.get(event.type) ?? [])]) {
				fn(event);
				if (stopped) break;
			}
			return true;
		},
	};
	globalThis.self = fakeSelf;

	t.after(() => {
		if (origSelf === undefined) delete globalThis.self;
		else globalThis.self = origSelf;
		globalThis.fetch = origFetch;
		if (origSyncFrozen === undefined) delete globalThis.__stompSyncFrozen;
		else globalThis.__stompSyncFrozen = origSyncFrozen;
	});

	const lifecycleSeen = [];
	fakeSelf.addEventListener('install', () => lifecycleSeen.push('install'));
	fakeSelf.addEventListener('activate', () => lifecycleSeen.push('activate'));
	fakeSelf.addEventListener('fetch', (event) => {
		if (event.request.url.endsWith('/hello')) {
			event.respondWith(
				new Response('world', {
					status: 201,
					statusText: 'Created',
					headers: { 'x-test': 'yes' },
				}),
			);
			assert.throws(
				() => event.respondWith(new Response('dup')),
				(err) => err?.name === 'InvalidStateError',
			);
		}
	});

	await loadOfflineWorker();
	assert.equal(globalThis.__stompSyncFrozen, true);
	assert.equal(
		fakeSelf.location.href,
		'https://offline.example/stomp/serviceWorker.js',
	);
	assert.equal(fakeSelf.registration.scope, 'https://offline.example/stomp/');
	assert.equal(typeof fakeSelf.Client, 'function');
	assert.equal(typeof fakeSelf.WindowClient, 'function');

	// Wait for install -> activate lifecycle ticks.
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.deepEqual(lifecycleSeen, ['install', 'activate']);

	// Client registration and WindowClient postMessage.
	fakeSelf.dispatchEvent({
		type: 'message',
		ports: [],
		data: {
			__pmOffline: {
				kind: 'client',
				id: 'c1',
				url: 'https://offline.example/',
				type: 'window',
			},
		},
	});
	const client = await fakeSelf.clients.get('c1');
	assert.ok(client instanceof fakeSelf.WindowClient);
	assert.equal((await fakeSelf.clients.matchAll()).length, 1);
	client.postMessage({ ping: 1 });
	assert.deepEqual(posted[posted.length - 1], {
		__pmOffline: { kind: 'client', id: 'c1', data: { ping: 1 } },
	});

	// Same-origin fetch proxies as asset request and resolves from reply message.
	const assetPromise = fakeSelf.fetch('/stomp/app.js?v=1');
	const assetReq = posted[posted.length - 1].__pmOffline;
	assert.equal(assetReq.kind, 'asset');
	assert.equal(assetReq.path, '/stomp/app.js?v=1');
	fakeSelf.dispatchEvent({
		type: 'message',
		ports: [],
		data: {
			__pmOffline: {
				kind: 'asset',
				id: assetReq.id,
				blob: new Blob(['console.log(1)'], { type: 'text/javascript' }),
				type: 'text/javascript',
			},
		},
	});
	const assetRes = await assetPromise;
	assert.equal(assetRes.status, 200);
	assert.equal(await assetRes.text(), 'console.log(1)');

	// Missing asset resolves 404.
	const missingPromise = fakeSelf.fetch('/stomp/missing.js');
	const missingReq = posted[posted.length - 1].__pmOffline;
	fakeSelf.dispatchEvent({
		type: 'message',
		ports: [],
		data: { __pmOffline: { kind: 'asset', id: missingReq.id } },
	});
	assert.equal((await missingPromise).status, 404);

	// Fetch event dispatches to SW listener and posts response back.
	fakeSelf.dispatchEvent({
		type: 'message',
		ports: [],
		data: {
			__pmOffline: {
				kind: 'fetch',
				id: 99,
				url: 'https://offline.example/stomp/hello',
				method: 'GET',
				headers: [],
				mode: 'no-cors',
			},
		},
	});
	await new Promise((resolve) => setTimeout(resolve, 25));
	const fetchReply = posted.find(
		(m) => m.__pmOffline?.kind === 'response' && m.__pmOffline.id === 99,
	);
	assert.ok(fetchReply);
	assert.equal(fetchReply.__pmOffline.status, 201);
	assert.equal(fetchReply.__pmOffline.statusText, 'Created');
	assert.ok(
		fetchReply.__pmOffline.headers.some(
			([k, v]) => k === 'x-test' && v === 'yes',
		),
	);

	// Removing client deletes it from clients registry.
	fakeSelf.dispatchEvent({
		type: 'message',
		ports: [],
		data: { __pmOffline: { kind: 'client', id: 'c1', gone: true } },
	});
	assert.equal(await fakeSelf.clients.get('c1'), undefined);
});
