import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { carry } from './src/inject/webTransport.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeHarness(rpcAnswer) {
	const posted = [];
	const listeners = new Map();
	let portClosed = false;
	const ended = [];
	const settled = [];
	const streamsCreated = [];

	class FakeWebTransportError extends Error {
		constructor(init) {
			super(init.message);
			this.streamErrorCode = init.streamErrorCode;
		}
	}
	class FakeBidirectionalStream {}

	const ctx = {
		origin: 'https://example.test',
		modern: true,
		Reflect,
		realm: {
			Object,
			ReadableStream,
			WritableStream,
			WebTransportError: FakeWebTransportError,
			WebTransportBidirectionalStream: FakeBidirectionalStream,
			opener: null,
		},
		client: {
			names: { client: '$c' },
			routedClient: () => null,
			bare: {
				transport: {
					init: async () => {},
					rpc: {
						call: async () => rpcAnswer,
					},
				},
			},
		},
		ports: {
			privateChannel: () => [{ id: 'ours' }, { id: 'theirs' }],
			onPort: (_port, type, fn) => {
				listeners.set(type, fn);
			},
			post: (_port, message, transfer) => {
				posted.push({ message, transfer });
			},
			closePort: () => {
				portClosed = true;
			},
		},
		end: (session, message, error) => {
			session.over = true;
			ended.push({ message, error });
		},
		settle: (prop, fulfilled, value) => {
			prop.done = [fulfilled, value];
			settled.push({ prop, fulfilled, value });
		},
		natives: { Promise, Uint8Array, RangeError, TypeError },
		isBuffer: (v) => v instanceof ArrayBuffer || ArrayBuffer.isView(v),
		copy: (v) =>
			ArrayBuffer.isView(v)
				? new Uint8Array(
						v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength),
					)
				: new Uint8Array(v.slice(0)),
		sessionError: (message) => new FakeWebTransportError({ message }),
		withStack: (err) => err,
		hook: (proto, table, impl) => {
			for (const [key, desc] of Object.entries(impl)) {
				Object.defineProperty(proto, key, {
					configurable: true,
					get: desc.get
						? function () {
								return desc.get(table.get(this));
							}
						: undefined,
				});
			}
		},
		stream: (session, part) => {
			streamsCreated.push(part);
			const events = [];
			session.controllers[part] = {
				events,
				enqueue: (chunk) => events.push(['enqueue', chunk]),
				close: () => events.push(['close']),
				error: (reason) => events.push(['error', reason]),
			};
		},
	};

	const session = {
		over: false,
		ready: { name: 'ready' },
		closed: { name: 'closed' },
		draining: { name: 'draining' },
		creations: [],
		streams: [],
		controllers: [],
		writes: [],
		numbers: [1024, null, null, 2],
		url: 'https://example.test/wt',
		protocols: ['h3'],
		headers: [],
		hashes: [],
		anticipated: [null, null],
		datagramBytes: false,
	};

	return {
		ctx,
		session,
		posted,
		listeners,
		ended,
		settled,
		streamsCreated,
		isPortClosed: () => portClosed,
	};
}

test('webTransport carry handles handshake failure cleanly', async () => {
	const { carry } = await loadModule();
	const h = makeHarness({ result: 'failure' });

	const ok = await carry(h.ctx, h.session);
	assert.equal(ok, false);
	assert.equal(h.isPortClosed(), true);
	assert.equal(h.ended.length, 1);
	assert.equal(h.ended[0].message, 'Opening handshake failed.');
});

test('webTransport carry handles streams, datagrams, errors, and clean close', async () => {
	const { carry } = await loadModule();
	const h = makeHarness({
		result: 'success',
		protocol: 'h3',
		maxDatagramSize: 1200,
	});

	let pendingCalled = false;
	h.session.pending = () => {
		pendingCalled = true;
	};
	let queuedWriteResolved = false;
	h.session.writes.push([
		new Uint8Array([1, 2, 3]),
		() => {
			queuedWriteResolved = true;
		},
		() => {},
	]);

	const ok = await carry(h.ctx, h.session);
	assert.equal(ok, true);
	assert.equal(h.session.protocol, 'h3');
	assert.equal(h.session.numbers[0], 1200);
	assert.deepEqual(h.streamsCreated, [0, 1, 2, 3]);
	assert.equal(pendingCalled, true);
	assert.equal(queuedWriteResolved, true);
	assert.equal(h.posted[0].message.t, 'd');

	// Open a bidirectional stream and acknowledge it with 'n'
	const bidiPromise = h.session.live.open(false);
	const openMsg = h.posted.find((p) => p.message.t === 'o');
	assert.ok(openMsg);
	const onMessage = h.listeners.get('message');
	onMessage({ t: 'n', id: openMsg.message.id });
	const bidi = await bidiPromise;
	assert.ok(bidi.readable instanceof ReadableStream);
	assert.ok(bidi.writable instanceof WritableStream);

	// Incoming bytes & close on readable
	const reader = bidi.readable.getReader();
	onMessage({
		t: 'b',
		id: openMsg.message.id,
		b: new Uint8Array([9, 8]).buffer,
	});
	const chunk1 = await reader.read();
	assert.deepEqual([...chunk1.value], [9, 8]);
	onMessage({ t: 'b', id: openMsg.message.id });
	const chunk2 = await reader.read();
	assert.equal(chunk2.done, true);

	// Server-initiated incoming uni stream goes to controller 3
	onMessage({ t: 'i', id: 99, uni: true });
	assert.equal(h.session.controllers[3].events.length, 1);
	assert.equal(h.session.controllers[3].events[0][0], 'enqueue');

	// Stream reset error on server stream (w: true -> STOP_SENDING)
	onMessage({ t: 'e', id: openMsg.message.id, w: true, code: 7 });

	// Datagrams drop oldest beyond incomingHighWaterMark (2)
	onMessage({ t: 'D', b: new Uint8Array([1]).buffer });
	onMessage({ t: 'D', b: new Uint8Array([2]).buffer });
	onMessage({ t: 'D', b: new Uint8Array([3]).buffer });
	await h.session.live.pull();
	assert.deepEqual([...h.session.controllers[0].events[0][1]], [2]);

	// Clean close settles `closed`, closes incoming controllers, closes port
	h.session.live.close(1000, 'bye');
	assert.equal(h.isPortClosed(), true);
	assert.equal(h.ended[0].message, 'The session is closed.');
	const closedSettle = h.settled.find((s) => s.prop === h.session.closed);
	assert.deepEqual(closedSettle.value, { closeCode: 1000, reason: 'bye' });
	assert.ok(h.session.controllers[2].events.some((e) => e[0] === 'close'));
	assert.ok(h.session.controllers[3].events.some((e) => e[0] === 'close'));
});
