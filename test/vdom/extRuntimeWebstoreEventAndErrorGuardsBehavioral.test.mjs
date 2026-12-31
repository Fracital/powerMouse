import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebstore() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { storePage } from './src/extensions/runtime/webstore.ts';
				export { NO_RECEIVER } from './src/extensions/runtime/context.ts';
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

function makeFixture(getInfoById = () => null) {
	const chrome = {};
	const channels = [];
	const listeners = new Map();
	class FakeBC {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			this.handlers = new Map();
			channels.push(this);
		}
		postMessage(msg) {
			// Respond synchronously on the same channel when storePage asks management.get.
			if (msg?.t === 'extapi' && msg.api === 'management' && msg.fn === 'get') {
				const id = msg.args?.[0];
				const value = getInfoById(id);
				queueMicrotask(() => {
					for (const fn of this.handlers.get('message') ?? []) {
						fn({ data: { t: 'extapi-res', id: msg.id, value } });
					}
				});
			}
		}
		emitMessage(data) {
			for (const fn of this.handlers.get('message') ?? []) fn({ data });
		}
		close() {}
	}
	const globalObj = { chrome };
	const natives = {
		global: globalObj,
		BroadcastChannel: FakeBC,
		async fetch(_url, init) {
			const req = JSON.parse(init?.body ?? '{}');
			const value =
				req.area === 'management' && req.call === 'get'
					? getInfoById(req.args?.[0])
					: null;
			return { text: async () => JSON.stringify({ value }) };
		},
		Promise,
		JSON,
		Error,
		TypeError,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		setTimeout,
		clearTimeout,
		callback: (fn) => fn,
		addEventListener(type, fn) {
			if (this instanceof FakeBC) {
				let list = this.handlers.get(type);
				if (!list) this.handlers.set(type, (list = []));
				list.push(fn);
			} else {
				listeners.set(type, fn);
			}
		},
		randomUUID: () => 'uuid-ws-1',
		console: { error: () => {}, warn: () => {} },
	};
	return { chrome, channels, natives };
}

test('storePage runtime.connect and sendMessage validate extensionId and report NO_RECEIVER', async () => {
	const { NO_RECEIVER, storePage, useNatives } = await loadWebstore();
	const f = makeFixture();
	useNatives(f.natives);

	storePage('ws-chan', 'ws-changes', 'ws-tok');
	const rt = f.chrome.runtime;
	assert.equal(rt.id, undefined);

	// Non-string first arg throws TypeError.
	assert.throws(() => rt.connect(123), TypeError);
	assert.throws(() => rt.sendMessage(123), TypeError);

	// connect returns port with working listener helpers and fires onDisconnect with lastError.
	const port = rt.connect('a'.repeat(32), { name: 'p1' });
	assert.equal(port.name, 'p1');
	const noop = () => {};
	port.onMessage.addListener(noop);
	assert.equal(port.onMessage.hasListener(noop), true);
	assert.equal(port.onMessage.hasListeners(), true);
	port.onMessage.removeListener(noop);
	assert.equal(port.onMessage.hasListener(noop), false);
	assert.equal(port.onMessage.hasListeners(), false);
	assert.throws(
		() => port.postMessage('hi'),
		/Attempting to use a disconnected port object/,
	);

	const discErr = await new Promise((resolve) => {
		port.onDisconnect.addListener((p) => {
			assert.equal(p, port);
			resolve(rt.lastError);
		});
	});
	assert.deepEqual(discErr, { message: NO_RECEIVER });
	assert.equal(rt.lastError, undefined);

	// sendMessage rejects without callback and sets lastError during callback.
	await assert.rejects(rt.sendMessage('a'.repeat(32), { x: 1 }), {
		message: NO_RECEIVER,
	});
	const cbErr = await new Promise((resolve) => {
		rt.sendMessage('a'.repeat(32), { x: 1 }, () => resolve(rt.lastError));
	});
	assert.deepEqual(cbErr, { message: NO_RECEIVER });
	assert.equal(rt.lastError, undefined);
});

test('storePage dispatches management installed/updated/removed events in Chrome order', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const id = 'b'.repeat(32);
	let current = { id, name: 'Ext', version: '1.0', enabled: true };
	const f = makeFixture((reqId) => (reqId === id ? current : null));
	useNatives(f.natives);

	storePage('ws-chan-2', 'ws-changes-2', 'ws-tok-2');
	const mgmt = f.chrome.management;
	const log = [];
	mgmt.onEnabled.addListener((info) => log.push(['enabled', info.version]));
	mgmt.onDisabled.addListener((info) =>
		log.push(['disabled', info.version, info.enabled]),
	);
	mgmt.onInstalled.addListener((info) => log.push(['installed', info.version]));
	mgmt.onUninstalled.addListener((extId) => log.push(['uninstalled', extId]));

	const changesBus = f.channels.find((c) => c.name === 'ws-changes-2');
	assert.ok(changesBus);

	changesBus.emitMessage({ type: 'installed', id });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(log, [
		['enabled', '1.0'],
		['installed', '1.0'],
	]);

	log.length = 0;
	current = { id, name: 'Ext', version: '2.0', enabled: true };
	changesBus.emitMessage({ type: 'updated', id });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(log, [
		['disabled', '1.0', true],
		['enabled', '2.0'],
		['installed', '2.0'],
	]);

	log.length = 0;
	changesBus.emitMessage({ type: 'removed', id });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(log, [
		['disabled', '2.0', false],
		['uninstalled', id],
	]);
});
