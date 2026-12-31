import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export {
					connect,
					receiveMessages,
					sendMessage,
				} from './src/extensions/runtime/messaging.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	setInterval: globalThis.setInterval.bind(globalThis),
	clearInterval: globalThis.clearInterval.bind(globalThis),
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeEvent() {
	const listeners = [];
	return {
		listeners,
		api: {
			addListener(fn) {
				listeners.push(fn);
			},
		},
		dispatch(args) {
			return listeners.map((fn) => fn(...args));
		},
	};
}

function createBus() {
	const contexts = new Set();
	return {
		makeContext({
			id,
			extId = 'a'.repeat(32),
			kind = 'page',
			tabId = 1,
			frameId = 0,
			userScript = false,
			listenerErrors = [],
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
				userScript,
				_handlers: handlers,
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
					let ev = events.get(name);
					if (!ev) events.set(name, (ev = makeEvent()));
					return ev;
				},
				sender() {
					return { id: extId, tab: { id: tabId }, frameId };
				},
				hub: async () => false,
				listenerError(err) {
					listenerErrors.push(err);
				},
			};
			contexts.add(ctx);
			return ctx;
		},
	};
}

test('receiveMessages routes external senders to onMessageExternal and onConnectExternal, and handles rejected async reply', async () => {
	const bus = createBus();
	const errors = [];
	const host = bus.makeContext({
		id: 'host',
		extId: 'h'.repeat(32),
		listenerErrors: errors,
	});
	const caller = bus.makeContext({ id: 'caller', extId: 'c'.repeat(32) });

	mod.receiveMessages(host);
	mod.receiveMessages(caller);

	host.peers.set('caller', {
		ctx: 'caller',
		kind: 'page',
		tabId: 1,
		frameId: 0,
		url: '',
		m: true,
		c: true,
	});
	caller.peers.set('host', {
		ctx: 'host',
		kind: 'page',
		tabId: 1,
		frameId: 0,
		url: '',
		m: true,
		c: true,
	});

	const extMessages = [];
	host
		.event('runtime.onMessageExternal')
		.api.addListener((msg, sender, sendResponse) => {
			extMessages.push({ msg, senderId: sender.id });
			if (msg === 'reject') return Promise.reject(new Error('async boom'));
			sendResponse({ ok: true, got: msg });
		});
	host.event('runtime.onMessage').api.addListener(() => {
		throw new Error('should not hit internal onMessage');
	});

	assert.deepEqual(await mod.sendMessage(caller, { kind: 'ext' }, 'hi'), {
		ok: true,
		got: 'hi',
	});
	assert.deepEqual(extMessages, [{ msg: 'hi', senderId: 'c'.repeat(32) }]);

	assert.equal(
		await mod.sendMessage(caller, { kind: 'ext' }, 'reject'),
		undefined,
	);
	assert.equal(errors.length, 1);
	assert.equal(errors[0].message, 'async boom');

	const portEvents = [];
	host.event('runtime.onConnectExternal').api.addListener((port) => {
		port.onMessage.addListener((msg) => {
			portEvents.push(['msg', port.name, port.sender.id, msg]);
			port.postMessage({ pong: msg });
		});
		// Spoofed message from unknown context is ignored
		caller.post({ t: 'pm', port: 'no-such', from: 'stranger', json: '"bad"' });
	});

	const port = mod.connect(caller, { kind: 'ext' }, 'ext-pipe');
	const reply = await new Promise((resolve) => {
		port.onMessage.addListener(resolve);
		port.postMessage('ping');
	});
	assert.deepEqual(reply, { pong: 'ping' });
	assert.deepEqual(portEvents, [['msg', 'ext-pipe', 'c'.repeat(32), 'ping']]);

	port.disconnect();
	assert.throws(
		() => port.postMessage('after'),
		/Attempting to use a disconnected port object/,
	);
});

test('userScript contexts route messages and ports to onUserScriptMessage and onUserScriptConnect', async () => {
	const bus = createBus();
	const extId = 'u'.repeat(32);
	const bg = bus.makeContext({ id: 'bg', extId, kind: 'background' });
	const us = bus.makeContext({
		id: 'us',
		extId,
		kind: 'content',
		userScript: true,
	});

	mod.receiveMessages(bg);
	mod.receiveMessages(us);

	us.peers.set('bg', {
		ctx: 'bg',
		kind: 'background',
		tabId: -1,
		frameId: -1,
		url: '',
		m: true,
		c: true,
	});

	bg.event('runtime.onUserScriptMessage').api.addListener(
		(msg, _sender, sendResponse) => {
			sendResponse({ us: msg });
		},
	);
	bg.event('runtime.onMessage').api.addListener(() => {
		throw new Error('should not hit onMessage');
	});

	assert.deepEqual(await mod.sendMessage(us, { kind: 'ext' }, 123), {
		us: 123,
	});

	bg.event('runtime.onUserScriptConnect').api.addListener((port) => {
		port.onMessage.addListener((msg) => port.postMessage(`echo:${msg}`));
	});

	const port = mod.connect(us, { kind: 'ext' }, 'us-pipe');
	const reply = await new Promise((resolve) => {
		port.onMessage.addListener(resolve);
		port.postMessage('hello');
	});
	assert.equal(reply, 'echo:hello');
	port.disconnect();
});
