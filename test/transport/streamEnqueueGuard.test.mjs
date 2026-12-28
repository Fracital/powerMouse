import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const entry = `${outDir}stream-enqueue-guard-entry.mjs`;
const bundle = `${outDir}stream-enqueue-guard.mjs`;
writeFileSync(
	entry,
	`export { rawOverPort } from ${JSON.stringify(`${root}src/transport/shards.ts`)};
export { serveH3 } from ${JSON.stringify(`${root}src/transport/http3/h3Thread.ts`)};
export { default as Http3Transport } from ${JSON.stringify(`${root}src/transport/http3/Http3Transport.ts`)};
export { wispSocketPipe } from ${JSON.stringify(`${root}src/transport/wispWebTransport.ts`)};
export { RpcHelper } from ${JSON.stringify(`${root}src/transport/rpc.ts`)};
`,
);
await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: bundle,
	logLevel: 'silent',
});

const { rawOverPort, serveH3, Http3Transport, wispSocketPipe, RpcHelper } =
	await import(`${bundle}?${Date.now()}`);

test('shards.rawOverPort ignores in-flight data chunks after read.cancel()', async () => {
	const { port1, port2 } = new MessageChannel();
	const errors = [];
	const onUncaught = (err) => errors.push(err);
	process.on('uncaughtException', onUncaught);
	try {
		let resolveSettled;
		const settledPromise = new Promise((r) => (resolveSettled = r));
		const raw = rawOverPort(
			port1,
			{ send: false, closeReason: false },
			resolveSettled,
		);
		const receivedOnShard = [];
		port2.onmessage = ({ data }) => receivedOnShard.push(data);
		port2.start();

		await raw.read.cancel('done');
		// Simulate in-flight data arriving after cancel before shard processes cancel
		const buf = new Uint8Array([1, 2, 3, 4]).buffer;
		port2.postMessage({ type: 'data', chunks: [buf] }, [buf]);
		port2.postMessage({ type: 'end' });

		await settledPromise;
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(errors.length, 0, `unexpected errors: ${errors.map(String)}`);
		assert.ok(receivedOnShard.some((m) => m.type === 'cancel'));
	} finally {
		process.off('uncaughtException', onUncaught);
		port1.close();
		port2.close();
	}
});

test('wispWebTransport.wispSocketPipe ignores onmessage after read.cancel() before onclose', async () => {
	const origWebSocket = globalThis.WebSocket;
	let activeSocket = null;
	class FakeWebSocket {
		static OPEN = 1;
		readyState = 1;
		binaryType = 'blob';
		onmessage = null;
		onclose = null;
		onerror = null;
		closed = false;
		constructor() {
			// eslint-disable-next-line @typescript-eslint/no-this-alias -- capture constructed mock socket for test assertions
			activeSocket = this;
			queueMicrotask(() => {
				this.onmessage?.({ data: new Uint8Array([0x03, 0, 0, 0, 0]).buffer });
			});
		}
		send() {}
		close() {
			// Deliberately do NOT fire onclose synchronously (matches real WebSocket)
			this.closed = true;
		}
	}
	globalThis.WebSocket = FakeWebSocket;
	try {
		const pipe = await wispSocketPipe('wss://relay.example/', []);
		await pipe.read.cancel('consumer done');
		assert.equal(activeSocket.closed, true);
		// In-flight frame arrives before onclose
		assert.doesNotThrow(() => {
			activeSocket.onmessage?.({
				data: new Uint8Array([0x02, 1, 0, 0, 0, 99]).buffer,
			});
		});
		// Now onclose fires cleanly
		assert.doesNotThrow(() => {
			activeSocket.onclose?.({ code: 1000 });
		});
	} finally {
		globalThis.WebSocket = origWebSocket;
	}
});

test('h3Thread.serveH3 ignores in-flight datagrams after readable.cancel()', async () => {
	const modPath = `${outDir}fake-h3-mod.mjs`;
	writeFileSync(
		modPath,
		`export default async function init() {}
export async function connect(_host, readable, writable) {
	await readable.cancel('closed early');
	const writer = writable.getWriter();
	writer.close().catch(() => {});
	return {
		alive: true,
		handshake_ms: 1,
		pings: 0,
		stats: () => ({}),
		close() { this.alive = false; },
		async request() { return { status: 200, headers: [], body: null }; },
	};
}
`,
	);
	const listeners = [];
	const clientRpc = new RpcHelper(
		{ state: async () => {} },
		'$stomp$h3',
		(data) => {
			for (const fn of listeners) fn({ data });
		},
	);
	const fakeScope = {
		addEventListener(type, fn) {
			if (type === 'message') listeners.push(fn);
		},
		postMessage(data) {
			clientRpc.receive(data);
		},
	};
	serveH3(fakeScope);

	const errors = [];
	const onUncaught = (err) => errors.push(err);
	process.on('uncaughtException', onUncaught);
	const { port1, port2 } = new MessageChannel();
	try {
		await clientRpc.call('load', modPath);
		const connected = await clientRpc.call(
			'connect',
			{ host: 'example.com:443', options: {}, port: port2 },
			[port2],
		);
		assert.equal(typeof connected.conn, 'number');
		// Send in-flight datagram after readable was cancelled inside connect()
		const buf = new Uint8Array([9, 8, 7, 6]).buffer;
		port1.postMessage(buf, [buf]);
		port1.postMessage('end');
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(errors.length, 0, `unexpected errors: ${errors.map(String)}`);
		await clientRpc.call('close', connected.conn);
	} finally {
		process.off('uncaughtException', onUncaught);
		port1.close();
		port2.close();
	}
});

test('Http3Transport watch.readable handles cancel() racing with pending source.read()', async () => {
	let resolveRead = null;
	let readCount = 0;
	const fakeChannel = {
		read: new ReadableStream({
			pull(controller) {
				readCount++;
				if (readCount === 1) {
					return new Promise((resolve) => {
						resolveRead = () => {
							controller.enqueue(new Uint8Array([1, 2, 3]));
							resolve();
						};
					});
				}
				controller.close();
			},
		}),
		write: new WritableStream({ write() {} }),
	};
	const fakeBase = {
		ready: true,
		init: async () => {},
		client: {
			connect_udp: async () => fakeChannel,
		},
		request: async () => ({ status: 200, headers: [], body: null }),
		connect: async () => {},
	};
	const h3RaceModPath = `${outDir}fake-h3-race-mod.mjs`;
	writeFileSync(
		h3RaceModPath,
		`export default async function init() {}
export async function connect(_host, readable, writable) {
	const reader = readable.getReader();
	const pending = reader.read();
	await new Promise((r) => setTimeout(r, 10));
	const cancelPromise = reader.cancel('aborted');
	globalThis.__resolveH3Read?.();
	await Promise.all([pending, cancelPromise]);
	const writer = writable.getWriter();
	writer.close().catch(() => {});
	throw new Error('handshake aborted');
}
`,
	);
	globalThis.__resolveH3Read = () => resolveRead?.();
	const rejections = [];
	const onRejection = (err) => rejections.push(err);
	process.on('unhandledRejection', onRejection);
	try {
		const transport = new Http3Transport(fakeBase, {
			module: h3RaceModPath,
			force: ['https://eslint.org'],
			dns: false,
		});
		const res = await transport.request(
			new URL('https://eslint.org/'),
			'GET',
			null,
			[],
			undefined,
		);
		assert.equal(res.status, 200);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(
			rejections.length,
			0,
			`unexpected unhandled rejections: ${rejections.map(String)}`,
		);
	} finally {
		delete globalThis.__resolveH3Read;
		process.off('unhandledRejection', onRejection);
	}
});
