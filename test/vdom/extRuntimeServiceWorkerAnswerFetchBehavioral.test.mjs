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

test('workerGlobal answerFetch handles take/skip/error/duplicate/invalid-url and routes swm messages', async (t) => {
	const { workerGlobal, useNatives } = await loadServiceWorker();
	const target = new EventTarget();
	const posted = [];
	const onMap = new Map();
	const workerCalls = [];
	const extId = 'b'.repeat(32);

	const keys = [
		'registration',
		'serviceWorker',
		'clients',
		'skipWaiting',
		'oninstall',
		'onactivate',
		'onfetch',
		'onmessage',
		'addEventListener',
		'removeEventListener',
		'ExtendableEvent',
		'FetchEvent',
		'ExtendableMessageEvent',
		'Client',
		'WindowClient',
	];
	const saved = new Map(
		keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
	);
	t.after(() => {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	});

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
		randomUUID: () => 'u-1',
		structuredClone,
		callback: (fn) => fn,
		stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
		addEventListener: (_type, fn, opts) =>
			EventTarget.prototype.addEventListener.call(target, _type, fn, opts),
		removeEventListener: (_type, fn, opts) =>
			EventTarget.prototype.removeEventListener.call(target, _type, fn, opts),
		dispatchEvent: (ev) => EventTarget.prototype.dispatchEvent.call(target, ev),
	});

	const ctx = {
		id: 'sw-2',
		ext: { id: extId },
		peers: new Map(),
		on(type, fn) {
			onMap.set(type, fn);
		},
		post(msg) {
			posted.push(msg);
			return true;
		},
		worker: async (...args) => {
			workerCalls.push(args);
		},
		hub: async () => undefined,
	};

	workerGlobal(ctx, `https://${extId}.invalid/sw.js`);

	let lateEvent;
	globalThis.addEventListener('fetch', (ev) => {
		if (ev.request.url.endsWith('/ok')) {
			ev.respondWith(
				new Response('hello-sw', {
					status: 201,
					statusText: 'Created',
					headers: { 'x-sw': '1' },
				}),
			);
		} else if (ev.request.url.endsWith('/reject')) {
			ev.respondWith(Promise.reject(new Error('net fail')));
		} else if (ev.request.url.endsWith('/skip')) {
			lateEvent = ev;
		}
	});

	const gotMessages = [];
	globalThis.addEventListener('message', (ev) => {
		gotMessages.push({
			data: ev.data,
			origin: ev.origin,
			sourceUrl: ev.source?.url,
		});
	});

	// Fire load to activate worker and report fetch listener presence.
	target.dispatchEvent(new Event('load'));
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(workerCalls, [['serviceWorker', 'fetch', true]]);

	const onFetch = onMap.get('fetch');
	const makeMsg = (id, url) => ({
		id,
		clientId: 'c1',
		resultingClientId: '',
		request: { method: 'GET', url, headers: [], mode: 'cors' },
	});

	// Invalid URL -> take: false.
	onFetch(makeMsg('bad-1', 'http://[::1'));
	// Unhandled request -> take: false.
	onFetch(makeMsg('skip-1', 'https://example.test/skip'));
	// Handled request -> take: true, then answer payload.
	onFetch(makeMsg('ok-1', 'https://example.test/ok'));
	// Duplicate id ignored.
	onFetch(makeMsg('ok-1', 'https://example.test/ok'));
	// Rejected respondWith -> take: true, then empty reply.
	onFetch(makeMsg('rej-1', 'https://example.test/reject'));

	await new Promise((r) => setTimeout(r, 20));

	assert.deepEqual(
		posted.filter((m) => m.id === 'bad-1'),
		[{ t: 'fetch-r', id: 'bad-1', ctx: 'sw-2', take: false }],
	);
	assert.deepEqual(
		posted.filter((m) => m.id === 'skip-1'),
		[{ t: 'fetch-r', id: 'skip-1', ctx: 'sw-2', take: false }],
	);
	const okReplies = posted.filter((m) => m.id === 'ok-1');
	assert.equal(okReplies.length, 2);
	assert.equal(okReplies[0].take, true);
	assert.equal(okReplies[1].answer.status, 201);
	assert.equal(okReplies[1].answer.statusText, 'Created');
	assert.equal(Buffer.from(okReplies[1].answer.body).toString(), 'hello-sw');

	const rejReplies = posted.filter((m) => m.id === 'rej-1');
	assert.deepEqual(rejReplies, [
		{ t: 'fetch-r', id: 'rej-1', ctx: 'sw-2', take: true },
		{ t: 'fetch-r', id: 'rej-1', ctx: 'sw-2' },
	]);

	// Calling respondWith after dispatch finished throws InvalidStateError.
	assert.throws(
		() => lateEvent.respondWith(new Response('late')),
		/already finished/,
	);

	// swm routes only matching recipient.
	const onSwm = onMap.get('swm');
	onSwm({
		to: 'other',
		from: 'p1',
		url: `https://${extId}.invalid/a`,
		data: 1,
	});
	onSwm({
		to: 'sw-2',
		from: 'p1',
		url: `https://${extId}.invalid/popup.html`,
		top: true,
		data: { cmd: 'hi' },
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(gotMessages, [
		{
			data: { cmd: 'hi' },
			origin: `chrome-extension://${extId}`,
			sourceUrl: `chrome-extension://${extId}/popup.html`,
		},
	]);
});
