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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function makeEvent() {
	const listeners = [];
	return {
		listeners,
		api: {
			addListener: (fn) => listeners.push(fn),
			removeListener: (fn) => {
				const idx = listeners.indexOf(fn);
				if (idx >= 0) listeners.splice(idx, 1);
			},
			hasListener: (fn) => listeners.includes(fn),
		},
		dispatch(args) {
			return listeners.map((fn) => fn(...args));
		},
	};
}

function makeCtx({
	id,
	kind = 'popup',
	extId = 'a'.repeat(32),
	postImpl,
	hubImpl,
	tabId = 1,
	frameId = 0,
}) {
	const handlers = new Map();
	const posted = [];
	const events = new Map();
	const peers = new Map();
	const ctx = {
		id,
		kind,
		ext: { id: extId },
		place: { tabId, frameId },
		placed: Promise.resolve(),
		peers,
		events,
		lastError: undefined,
		userScript: false,
		on(type, fn) {
			let list = handlers.get(type);
			if (!list) handlers.set(type, (list = []));
			list.push(fn);
		},
		emit(type, msg) {
			for (const fn of handlers.get(type) ?? []) fn(msg);
		},
		post(msg) {
			posted.push(msg);
			return postImpl ? postImpl(msg) : true;
		},
		hub: hubImpl ?? (async () => false),
		sender: () => ({ id: extId }),
		listenerError: () => {},
		event(name) {
			const ev = makeEvent();
			events.set(name, ev);
			return ev;
		},
		posted,
	};
	return ctx;
}

test('Port guards ignore self-echo, wrong recipient, and unknown peers; multi-receiver stays open until last pd', async () => {
	const { connect, receiveMessages, useNatives } = await loadMessaging();
	useNatives({
		JSON,
		Object,
		Reflect,
		Error,
		Promise,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	const opener = makeCtx({ id: 'opener', kind: 'popup' });
	opener.peers.set('recv-1', {
		ctx: 'recv-1',
		kind: 'background',
		m: true,
		c: true,
	});
	opener.peers.set('recv-2', {
		ctx: 'recv-2',
		kind: 'options',
		m: true,
		c: true,
	});
	receiveMessages(opener);

	const port = connect(opener, { kind: 'ext' }, 'chan');
	const received = [];
	let disconnects = 0;
	port.onMessage.addListener((msg, p) => received.push([msg, p === port]));
	port.onDisconnect.addListener(() => {
		disconnects++;
	});

	// Queue a message before any receiver answers; undefined serializes to null.
	port.postMessage(undefined);
	await new Promise((r) => setTimeout(r, 10));

	const connectPkt = opener.posted.find((m) => m.t === 'connect');
	assert.ok(connectPkt);
	const portId = connectPkt.port;

	// First receiver answers: queued message flushes exactly once without `to`.
	opener.emit('connected', {
		t: 'connected',
		port: portId,
		to: 'opener',
		end: 'recv-1',
	});
	// Second receiver answers: must not re-flush queued messages.
	opener.emit('connected', {
		t: 'connected',
		port: portId,
		to: 'opener',
		end: 'recv-2',
	});
	const flushed = opener.posted.filter((m) => m.t === 'pm');
	assert.equal(flushed.length, 1);
	assert.equal(flushed[0].json, 'null');
	assert.equal('to' in flushed[0], false);

	// Ignored pm messages: self-echo, wrong `to`, and unknown `from`.
	opener.emit('pm', { t: 'pm', port: portId, from: 'opener', json: '"self"' });
	opener.emit('pm', {
		t: 'pm',
		port: portId,
		from: 'recv-1',
		to: 'someone-else',
		json: '"wrong-to"',
	});
	opener.emit('pm', {
		t: 'pm',
		port: portId,
		from: 'stranger',
		json: '"stranger"',
	});
	assert.equal(received.length, 0);

	// Valid pm from linked peer delivers deserialized value and port object.
	opener.emit('pm', {
		t: 'pm',
		port: portId,
		from: 'recv-1',
		to: 'opener',
		json: '{"ok":true}',
	});
	assert.deepEqual(received, [[{ ok: true }, true]]);

	// Self-echo pd and unknown peer pd do not disconnect.
	opener.emit('pd', { t: 'pd', port: portId, from: 'opener' });
	opener.emit('pd', { t: 'pd', port: portId, from: 'stranger' });
	assert.equal(disconnects, 0);

	// First receiver disconnecting keeps port alive while recv-2 remains.
	opener.emit('pd', { t: 'pd', port: portId, from: 'recv-1' });
	assert.equal(disconnects, 0);

	// Last receiver disconnecting fires onDisconnect once and cleans up events.
	opener.emit('pd', { t: 'pd', port: portId, from: 'recv-2' });
	assert.equal(disconnects, 1);
	assert.equal(opener.events.has(`port:${portId}.onMessage`), false);
	assert.equal(opener.events.has(`port:${portId}.onDisconnect`), false);

	// Post after disconnect throws exact Chrome error message.
	assert.throws(
		() => port.postMessage('late'),
		/Attempting to use a disconnected port object/,
	);

	// Manual disconnect after close is a no-op (no pd emitted).
	const pdCount = opener.posted.filter((m) => m.t === 'pd').length;
	port.disconnect();
	assert.equal(opener.posted.filter((m) => m.t === 'pd').length, pdCount);
});

test('Port.disconnect is idempotent, receiver post targets opener, and connect post failure scopes lastError', async () => {
	const { connect, receiveMessages, sendMessage, NO_RECEIVER, useNatives } =
		await loadMessaging();
	useNatives({
		JSON,
		Object,
		Reflect,
		Error,
		Promise,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	// Receiver end sets `to: opener` on postMessage and disconnect() does not fire own onDisconnect.
	const recv = makeCtx({ id: 'bg', kind: 'background' });
	const onConnect = recv.event('runtime.onConnect');
	let recvPort;
	let recvDisconnects = 0;
	onConnect.api.addListener((p) => {
		recvPort = p;
		p.onDisconnect.addListener(() => {
			recvDisconnects++;
		});
	});
	receiveMessages(recv);
	recv.emit('connect', {
		t: 'connect',
		port: 'p.1',
		from: 'tab-1',
		to: { kind: 'ext' },
		name: 'rx',
		sender: { id: 'a'.repeat(32) },
	});
	assert.ok(recvPort);
	recvPort.postMessage({ ping: 1 });
	const pm = recv.posted.find((m) => m.t === 'pm');
	assert.equal(pm.to, 'tab-1');

	recvPort.disconnect();
	recvPort.disconnect();
	assert.equal(recvDisconnects, 0);
	assert.equal(recv.posted.filter((m) => m.t === 'pd').length, 1);

	// connect() when ctx.post returns false fails port with NO_RECEIVER and clears lastError afterward.
	const failing = makeCtx({
		id: 'fail-ctx',
		kind: 'popup',
		postImpl: () => false,
	});
	failing.peers.set('bg', {
		ctx: 'bg',
		kind: 'background',
		m: true,
		c: true,
	});
	const failPort = connect(failing, { kind: 'ext' }, 'broken');
	const seenError = await new Promise((resolve) => {
		failPort.onDisconnect.addListener(() => resolve(failing.lastError));
	});
	assert.deepEqual(seenError, { message: NO_RECEIVER });
	assert.equal(failing.lastError, undefined);

	// sendMessage() when ctx.post returns false resolves cleanly to undefined.
	const res = await sendMessage(failing, { kind: 'ext' }, { hi: 1 });
	assert.equal(res, undefined);
});

test('backgroundOf uses existing peer, discovers via roll, wakes via hub, and catches rejected wake', async () => {
	const { backgroundOf, useNatives } = await loadMessaging();
	useNatives({
		JSON,
		Object,
		Reflect,
		Error,
		Promise,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});

	// Existing background peer returns immediately without roll or wake.
	let wakes = 0;
	const ctx1 = makeCtx({
		id: 'p1',
		hubImpl: async () => {
			wakes++;
			return true;
		},
	});
	const bg1 = { ctx: 'bg1', kind: 'background', m: true, c: true };
	ctx1.peers.set('bg1', bg1);
	assert.equal(await backgroundOf(ctx1), bg1);
	assert.equal(ctx1.posted.length, 0);
	assert.equal(wakes, 0);

	// Absent initially, arrives during roll wait: no hub wake called.
	const ctx2 = makeCtx({
		id: 'p2',
		postImpl: (m) => {
			if (m.t === 'roll') {
				setTimeout(() => {
					ctx2.peers.set('bg2', {
						ctx: 'bg2',
						kind: 'background',
						m: true,
						c: true,
					});
				}, 5);
			}
			return true;
		},
		hubImpl: async () => {
			wakes++;
			return true;
		},
	});
	const found2 = await backgroundOf(ctx2);
	assert.equal(found2?.ctx, 'bg2');
	assert.equal(wakes, 0);

	// Rejected hub wake is caught and returns undefined.
	const ctx3 = makeCtx({
		id: 'p3',
		hubImpl: async () => {
			throw new Error('wake unavailable');
		},
	});
	const found3 = await backgroundOf(ctx3);
	assert.equal(found3, undefined);
	assert.equal(
		ctx3.posted.some((m) => m.t === 'roll'),
		true,
	);
});
