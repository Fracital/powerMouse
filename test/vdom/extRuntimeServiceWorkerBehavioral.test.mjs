import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadServiceWorker() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { workerGlobal } from './src/extensions/runtime/serviceWorker.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('workerGlobal defines SW event classes, enforces FetchEvent.respondWith once, and runs install/activate', async () => {
	const { workerGlobal, useNatives } = await loadServiceWorker();
	const target = new EventTarget();
	const listeners = new Map();
	const workerCalls = [];
	const hubCalls = [];
	const posted = [];
	const onMap = new Map();

	useNatives({
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		Reflect,
		Function,
		Object,
		Promise,
		TypeError,
		Error,
		Event,
		EventTarget,
		Request,
		DOMException,
		setTimeout,
		randomUUID: () => 'uuid-1',
		structuredClone,
		stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
		addEventListener(_type, fn, opts) {
			return EventTarget.prototype.addEventListener.call(
				target,
				_type,
				fn,
				opts,
			);
		},
		removeEventListener(_type, fn, opts) {
			return EventTarget.prototype.removeEventListener.call(
				target,
				_type,
				fn,
				opts,
			);
		},
		dispatchEvent(ev) {
			return EventTarget.prototype.dispatchEvent.call(target, ev);
		},
	});

	const extId = 'e'.repeat(32);
	const ctx = {
		id: 'sw-1',
		ext: { id: extId },
		peers: new Map([
			[
				'page-1',
				{
					ctx: 'page-1',
					kind: 'extension',
					url: `chrome-extension://${extId}/popup.html`,
					frameId: 0,
				},
			],
		]),
		on(type, fn) {
			onMap.set(type, fn);
		},
		post(msg) {
			posted.push(msg);
			return true;
		},
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			return undefined;
		},
		worker: async (area, name, arg) => {
			workerCalls.push([area, name, arg]);
			return undefined;
		},
	};
	assert.ok(listeners);

	workerGlobal(ctx, `chrome-extension://${extId}/sw.js`);

	assert.equal(typeof globalThis.ExtendableEvent, 'function');
	assert.equal(typeof globalThis.FetchEvent, 'function');
	assert.equal(typeof globalThis.ExtendableMessageEvent, 'function');
	assert.throws(() => new globalThis.Client(), /Illegal constructor/);

	assert.equal(globalThis.serviceWorker.state, 'activated');
	assert.equal(globalThis.registration.scope, `chrome-extension://${extId}/`);
	assert.equal(await globalThis.skipWaiting(), undefined);

	// Lifecycle events and fetch listener reporting.
	const order = [];
	globalThis.oninstall = () => order.push('install');
	globalThis.onactivate = () => order.push('activate');
	globalThis.addEventListener('fetch', (ev) => {
		ev.respondWith(new Response('ok'));
		assert.throws(
			() => ev.respondWith(new Response('dup')),
			/already been responded to/,
		);
	});

	target.dispatchEvent(new Event('load'));
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(order, ['install', 'activate']);
	assert.deepEqual(workerCalls, [['serviceWorker', 'fetch', true]]);

	// Fetch event routed through ctx.on('fetch').
	onMap.get('fetch')({
		id: 'f-1',
		clientId: 'c-1',
		resultingClientId: 'c-2',
		request: {
			url: 'https://example.test/data',
			method: 'GET',
			headers: [],
			credentials: 'same-origin',
			cache: 'default',
			redirect: 'follow',
		},
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(posted[0].t, 'fetch-r');
	assert.equal(posted[0].take, true);
	assert.equal(posted[1].t, 'fetch-r');
	assert.equal(posted[1].answer.status, 200);
	assert.equal(new TextDecoder().decode(posted[1].answer.body), 'ok');

	// clients.openWindow delegates to hub.
	await globalThis.clients.openWindow('https://example.test/new');
	assert.deepEqual(hubCalls, [
		['tabs.create', { url: 'https://example.test/new' }],
	]);
});
