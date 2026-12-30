import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMessaging() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					backgroundOf,
					connect,
					receiveMessages,
					sendMessage,
				} from './src/extensions/runtime/messaging.ts';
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

function makeEvent() {
	const listeners = [];
	const api = {
		addListener(fn) {
			listeners.push(fn);
		},
		removeListener(fn) {
			const i = listeners.indexOf(fn);
			if (i >= 0) listeners.splice(i, 1);
		},
	};
	return {
		listeners,
		api,
		dispatch(args) {
			return listeners.map((fn) => fn(...args));
		},
	};
}

function createBus() {
	const contexts = new Set();
	return {
		contexts,
		makeContext({
			id,
			extId = 'a'.repeat(32),
			kind = 'extension',
			tabId = 1,
			frameId = 0,
			hubImpl = async () => false,
		}) {
			const handlers = new Map();
			const events = new Map();
			const ctx = {
				id,
				ext: { id: extId },
				kind,
				place: { tabId, frameId },
				placed: Promise.resolve(),
				peers: new Map(),
				events,
				lastError: undefined,
				userScript: false,
				on(type, fn) {
					let list = handlers.get(type);
					if (!list) handlers.set(type, (list = []));
					list.push(fn);
				},
				post(packet) {
					queueMicrotask(() => {
						for (const peer of contexts) {
							const list = peer._handlers.get(packet.t);
							if (list) for (const fn of list) fn(packet);
						}
					});
					return true;
				},
				event(name) {
					const ev = makeEvent();
					events.set(name, ev);
					return ev;
				},
				sender() {
					return { id: extId, tab: { id: tabId }, frameId };
				},
				hub: hubImpl,
				listenerError(err) {
					throw err;
				},
				_handlers: handlers,
			};
			contexts.add(ctx);
			return ctx;
		},
	};
}

test('sendMessage delivers sync, async callback, and promise replies and rejects with no receiver', async () => {
	const { receiveMessages, sendMessage, useNatives } = await loadMessaging();
	useNatives({
		JSON,
		Promise,
		Error,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	const bus = createBus();
	const sender = bus.makeContext({ id: 'sender', kind: 'content', tabId: 7 });
	const receiver = bus.makeContext({ id: 'bg', kind: 'background' });
	receiveMessages(sender);
	receiveMessages(receiver);

	// Rejects when no receiver is known (use hub returning false to avoid long wake wait).
	await assert.rejects(
		() => sendMessage(sender, { kind: 'ext' }, { ping: 1 }),
		/Receiving end does not exist/,
	);

	// Register peer presence.
	sender.peers.set('bg', {
		ctx: 'bg',
		kind: 'background',
		m: true,
		c: true,
		tabId: -1,
		frameId: -1,
	});

	const onMsg = receiver.event('runtime.onMessage');
	onMsg.api.addListener((msg, from, sendResponse) => {
		if (msg.mode === 'sync') sendResponse({ ok: msg.v * 2, from: from.tab.id });
		if (msg.mode === 'async') {
			setTimeout(() => sendResponse({ async: msg.v }), 5);
			return true;
		}
		if (msg.mode === 'promise') {
			return Promise.resolve({ promise: msg.v });
		}
		return undefined;
	});

	assert.deepEqual(
		await sendMessage(sender, { kind: 'ext' }, { mode: 'sync', v: 21 }),
		{ ok: 42, from: 7 },
	);
	assert.deepEqual(
		await sendMessage(sender, { kind: 'ext' }, { mode: 'async', v: 'hi' }),
		{ async: 'hi' },
	);
	assert.deepEqual(
		await sendMessage(sender, { kind: 'ext' }, { mode: 'promise', v: true }),
		{ promise: true },
	);
});

test('connect queues pre-handshake messages, exchanges both ways, and fires onDisconnect', async () => {
	const { connect, receiveMessages, useNatives } = await loadMessaging();
	useNatives({
		JSON,
		Promise,
		Error,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	const bus = createBus();
	const opener = bus.makeContext({ id: 'tab', kind: 'content', tabId: 3 });
	const receiver = bus.makeContext({ id: 'bg', kind: 'background' });
	receiveMessages(opener);
	receiveMessages(receiver);

	opener.peers.set('bg', {
		ctx: 'bg',
		kind: 'background',
		m: true,
		c: true,
		tabId: -1,
		frameId: -1,
	});

	const receivedByBg = [];
	const receivedByOpener = [];
	let bgPort;
	const disconnected = new Promise((resolve) => {
		receiver.event('runtime.onConnect').api.addListener((port) => {
			bgPort = port;
			assert.equal(port.name, 'chan');
			port.onMessage.addListener((msg) => {
				receivedByBg.push(msg);
				port.postMessage({ echo: msg });
			});
			port.onDisconnect.addListener(() => resolve(true));
		});
	});

	const openerPort = connect(opener, { kind: 'ext' }, 'chan');
	openerPort.onMessage.addListener((msg) => receivedByOpener.push(msg));
	// Queued before receiver acknowledges connect.
	openerPort.postMessage({ seq: 1 });
	openerPort.postMessage({ seq: 2 });

	await new Promise((r) => setTimeout(r, 30));
	assert.deepEqual(receivedByBg, [{ seq: 1 }, { seq: 2 }]);
	assert.deepEqual(receivedByOpener, [
		{ echo: { seq: 1 } },
		{ echo: { seq: 2 } },
	]);

	openerPort.disconnect();
	assert.equal(await disconnected, true);
	assert.throws(
		() => openerPort.postMessage({ after: true }),
		/disconnected port object/,
	);
	assert.ok(bgPort);
});

test('backgroundOf returns existing background or wakes via hub', async () => {
	const { backgroundOf, useNatives } = await loadMessaging();
	useNatives({
		JSON,
		Promise,
		Error,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	const bus = createBus();
	let wakeCalls = 0;
	const ctx = bus.makeContext({
		id: 'popup',
		kind: 'extension',
		hubImpl: async (name) => {
			if (name === 'wake') {
				wakeCalls++;
				setTimeout(() => {
					ctx.peers.set('bg-woken', {
						ctx: 'bg-woken',
						kind: 'background',
						m: true,
						c: true,
					});
				}, 5);
				return true;
			}
			return false;
		},
	});

	const woken = await backgroundOf(ctx);
	assert.equal(woken?.ctx, 'bg-woken');
	assert.equal(wakeCalls, 1);

	const cached = await backgroundOf(ctx);
	assert.equal(cached?.ctx, 'bg-woken');
	assert.equal(wakeCalls, 1);
});
