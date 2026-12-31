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

test('workerGlobal clients API, WindowClient methods, and ExtendableMessageEvent defaults', async (t) => {
	const { workerGlobal, useNatives } = await loadServiceWorker();
	const target = new EventTarget();
	const posted = [];
	const hubCalls = [];
	const onMap = new Map();
	const extId = 'f'.repeat(32);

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
		setTimeout: (fn) => {
			fn();
			return 1;
		},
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
		id: 'sw-1',
		ext: { id: extId },
		peers: new Map([
			[
				'win-1',
				{
					ctx: 'win-1',
					kind: 'extension',
					url: `https://${extId}.invalid/popup.html`,
					frameId: 0,
				},
			],
			[
				'cs-1',
				{
					ctx: 'cs-1',
					kind: 'content',
					url: 'https://site.test/',
					frameId: 0,
				},
			],
			[
				'bg-1',
				{
					ctx: 'bg-1',
					kind: 'background',
					url: `https://${extId}.invalid/sw.js`,
					frameId: -1,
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
	};

	workerGlobal(ctx, `https://${extId}.invalid/sw.js`);

	const { clients, skipWaiting, ExtendableMessageEvent, Client } = globalThis;
	const found = await clients.get('win-1');
	assert.equal(found.id, 'win-1');
	assert.equal(found.url, `chrome-extension://${extId}/popup.html`);
	assert.equal(found.type, 'window');
	assert.equal(found.frameType, 'top-level');
	assert.equal(found.lifecycleState, 'active');
	assert.equal(found.focused, false);
	assert.equal(found.visibilityState, 'visible');
	assert.deepEqual(found.ancestorOrigins, []);
	assert.equal(await found.focus(), found);
	assert.equal(await found.navigate('/next.html'), null);

	found.postMessage({ hello: 'client' });
	assert.deepEqual(posted[posted.length - 1], {
		t: 'swc',
		to: 'win-1',
		data: { hello: 'client' },
	});

	assert.equal(await clients.get('missing'), undefined);
	assert.equal((await clients.matchAll()).length, 1);
	assert.equal((await clients.matchAll({ type: 'all' })).length, 1);
	assert.deepEqual(await clients.matchAll({ type: 'worker' }), []);

	assert.equal(await clients.openWindow('/tab.html'), null);
	assert.deepEqual(hubCalls, [['tabs.create', { url: '/tab.html' }]]);
	assert.equal(await clients.claim(), undefined);
	assert.equal(await skipWaiting(), undefined);

	// Client cannot be constructed or called with a foreign receiver.
	assert.throws(() => new Client(), /Illegal constructor/);
	assert.throws(() => found.postMessage.call({}, 'x'), /Illegal constructor/);

	// ExtendableMessageEvent null init defaults.
	const msgEv = new ExtendableMessageEvent('message', null);
	assert.equal(msgEv.data, null);
	assert.equal(msgEv.origin, '');
	assert.equal(msgEv.lastEventId, '');
	assert.equal(msgEv.source, null);
	assert.deepEqual(msgEv.ports, []);
});
