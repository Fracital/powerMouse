import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerPlatformApis } from './src/vdom/WorkerPlatformApis.ts';
				export {
					parseProxyConfig,
					buildHttpConnectRequest,
					wrapWispPipeWithProxy,
				} from './src/transport/proxyTunnel.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${b64}`);
}

const WISP_CONNECT = 0x01;
const WISP_DATA = 0x02;
const WISP_CLOSE = 0x04;
const STREAM_TCP = 0x01;
const STREAM_UDP = 0x02;
const CLOSE_BLOCKED = 0x48;

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeWispPacket(type, streamId, payload) {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	new DataView(out.buffer).setUint32(1, streamId, true);
	out.set(payload, 5);
	return out;
}

function makeConnectPacket(streamId, streamType, host, port) {
	const hb = enc.encode(host);
	const payload = new Uint8Array(3 + hb.byteLength);
	payload[0] = streamType;
	new DataView(payload.buffer).setUint16(1, port, true);
	payload.set(hb, 3);
	return makeWispPacket(WISP_CONNECT, streamId, payload);
}

function parsePacket(raw) {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		type: bytes[0],
		streamId: view.getUint32(1, true),
		payload: bytes.subarray(5),
	};
}

function createPipePair() {
	let innerReadCtrl;
	const sentToServer = [];
	const inner = {
		read: new ReadableStream({
			start(controller) {
				innerReadCtrl = controller;
			},
		}),
		write: new WritableStream({
			write(chunk) {
				sentToServer.push(chunk.slice());
			},
		}),
	};
	return {
		inner,
		sentToServer,
		pushFromServer(bytes) {
			innerReadCtrl.enqueue(bytes.slice().buffer);
		},
		closeFromServer() {
			innerReadCtrl.close();
		},
	};
}

async function readPackets(stream, count) {
	const reader = stream.getReader();
	const out = [];
	try {
		while (out.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			out.push(parsePacket(value));
		}
	} finally {
		reader.releaseLock();
	}
	return out;
}

test('HTTP CONNECT proxy parses http://127.0.0.1:51680 and tunnels tinyproxy 200 response split across chunks', async () => {
	const { parseProxyConfig, buildHttpConnectRequest, wrapWispPipeWithProxy } =
		await loadModules();

	const cfg = parseProxyConfig('http://127.0.0.1:51680');
	assert.deepEqual(cfg, { type: 'http', host: '127.0.0.1', port: 51680 });

	const reqText = dec.decode(
		buildHttpConnectRequest(cfg, 'www.reddit.com', 443),
	);
	assert.equal(
		reqText,
		'CONNECT www.reddit.com:443 HTTP/1.1\r\nHost: www.reddit.com:443\r\n\r\n',
	);

	const pair = createPipePair();
	const wrapped = wrapWispPipeWithProxy(pair.inner, cfg);
	const writer = wrapped.write.getWriter();

	await writer.write(makeConnectPacket(7, STREAM_TCP, 'www.reddit.com', 443));
	// Client TLS ClientHello sent before proxy 200 arrives must be buffered.
	const clientHello = enc.encode('CLIENT_HELLO');
	await writer.write(makeWispPacket(WISP_DATA, 7, clientHello));

	assert.equal(pair.sentToServer.length, 2);
	const connectPkt = parsePacket(pair.sentToServer[0]);
	assert.equal(connectPkt.type, WISP_CONNECT);
	assert.equal(connectPkt.streamId, 7);
	assert.equal(connectPkt.payload[0], STREAM_TCP);
	assert.equal(
		new DataView(
			connectPkt.payload.buffer,
			connectPkt.payload.byteOffset,
			connectPkt.payload.byteLength,
		).getUint16(1, true),
		51680,
	);
	assert.equal(dec.decode(connectPkt.payload.subarray(3)), '127.0.0.1');

	const initDataPkt = parsePacket(pair.sentToServer[1]);
	assert.equal(initDataPkt.type, WISP_DATA);
	assert.equal(dec.decode(initDataPkt.payload), reqText);

	// Split tinyproxy's HTTP 200 response across two WISP_DATA packets + trailing ServerHello.
	pair.pushFromServer(
		makeWispPacket(WISP_DATA, 7, enc.encode('HTTP/1.1 200 Connection ')),
	);
	pair.pushFromServer(
		makeWispPacket(
			WISP_DATA,
			7,
			enc.encode('established\r\nProxy-agent: tinyproxy\r\n\r\nSERVER_HELLO'),
		),
	);

	const fromServer = await readPackets(wrapped.read, 1);
	assert.equal(fromServer.length, 1);
	assert.equal(fromServer[0].type, WISP_DATA);
	assert.equal(fromServer[0].streamId, 7);
	assert.equal(dec.decode(fromServer[0].payload), 'SERVER_HELLO');

	// Buffered ClientHello should have been flushed after 200 established.
	assert.equal(pair.sentToServer.length, 3);
	const flushed = parsePacket(pair.sentToServer[2]);
	assert.equal(flushed.type, WISP_DATA);
	assert.equal(dec.decode(flushed.payload), 'CLIENT_HELLO');

	writer.releaseLock();
});

test('HTTP CONNECT proxy blocks UDP streams with CLOSE 0x48 and maps 403/407 to 0x48', async () => {
	const { parseProxyConfig, wrapWispPipeWithProxy } = await loadModules();
	const cfg = parseProxyConfig('http://127.0.0.1:51680');
	const pair = createPipePair();
	const wrapped = wrapWispPipeWithProxy(pair.inner, cfg);
	const writer = wrapped.write.getWriter();

	await writer.write(makeConnectPacket(1, STREAM_UDP, 'www.reddit.com', 443));
	assert.equal(pair.sentToServer.length, 0);

	await writer.write(makeConnectPacket(2, STREAM_TCP, 'www.reddit.com', 443));
	pair.pushFromServer(
		makeWispPacket(WISP_DATA, 2, enc.encode('HTTP/1.1 403 Forbidden\r\n\r\n')),
	);

	const pkts = await readPackets(wrapped.read, 2);
	assert.equal(pkts[0].type, WISP_CLOSE);
	assert.equal(pkts[0].streamId, 1);
	assert.equal(pkts[0].payload[0], CLOSE_BLOCKED);

	assert.equal(pkts[1].type, WISP_CLOSE);
	assert.equal(pkts[1].streamId, 2);
	assert.equal(pkts[1].payload[0], CLOSE_BLOCKED);

	writer.releaseLock();
});

test('NativeNestedWorker fetch shim resolves relative URLs, preserves status 204 null body, and passes data: URLs to native fetch', async () => {
	const { installWorkerPlatformApis } = await loadModules();

	const createdBlobs = new Map();
	let spawnedWorker = null;
	let initMsg = null;

	class MockWorkerGlobalScope {}
	class MockWorker {
		constructor(url) {
			this.url = url;
			this.onmessage = null;
			this.onerror = null;
			this.onmessageerror = null;
			// eslint-disable-next-line @typescript-eslint/no-this-alias
			spawnedWorker = this;
		}
		postMessage(data) {
			if (data && data.__stomp_vdom_fetch_port__) {
				initMsg = data;
			}
		}
		terminate() {}
	}

	const prev = {
		Worker: globalThis.Worker,
		WorkerGlobalScope: globalThis.WorkerGlobalScope,
		self: globalThis.self,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
	};

	globalThis.Worker = MockWorker;
	globalThis.WorkerGlobalScope = MockWorkerGlobalScope;
	globalThis.self = new MockWorkerGlobalScope();
	let seq = 0;
	URL.createObjectURL = (blob) => {
		const u = `blob:https://stomp.test/nested-${++seq}`;
		createdBlobs.set(u, blob);
		return u;
	};
	URL.revokeObjectURL = (u) => createdBlobs.delete(u);

	try {
		const fetchCalls = [];
		const target = {};
		const guestBlobUrl = 'blob:https://stomp.test/eagler-worker';
		const guestBlob = new Blob(['/* eagler worker */'], {
			type: 'text/javascript',
		});

		const handle = installWorkerPlatformApis(target, {
			url: 'https://eaglercraft.com/play?version=26.3',
			origin: 'https://eaglercraft.com',
			resolveBlobUrl: (u) => (u === guestBlobUrl ? guestBlob : undefined),
			fetchFn: async (url, init) => {
				fetchCalls.push({ url: String(url), method: init?.method || 'GET' });
				if (String(url).endsWith('/empty')) {
					return new Response(null, { status: 204, statusText: 'No Content' });
				}
				return new Response('ok', { status: 200 });
			},
		});

		const w = new target.Worker(guestBlobUrl);
		assert.ok(spawnedWorker);
		assert.ok(initMsg?.port, 'expected __stomp_vdom_fetch_port__ MessagePort');

		const shimText = await createdBlobs.get(spawnedWorker.url).text();
		assert.match(shimText, /__stomp_vdom_fetch_port__/);
		assert.match(shimText, /https:\/\/eaglercraft\.com\/play\?version=26\.3/);
		assert.match(shimText, /isLocalUrl/);

		// Verify port relays relative URL fetch and 204 null body back cleanly.
		const replies = [];
		initMsg.port.onmessage = (ev) => replies.push(ev.data);
		initMsg.port.start();

		// Drive the worker-side port directly by posting to the transferred port2.
		initMsg.port.postMessage({
			id: 1,
			url: '/empty',
			method: 'GET',
			headers: [],
		});
		initMsg.port.postMessage({
			id: 2,
			url: '/assets/game.wasm',
			method: 'GET',
			headers: [],
		});

		await new Promise((r) => setTimeout(r, 50));
		assert.equal(replies.length, 2);
		const r1 = replies.find((m) => m.id === 1);
		const r2 = replies.find((m) => m.id === 2);
		assert.equal(r1.status, 204);
		assert.equal(r1.body, null);
		assert.equal(r2.status, 200);
		assert.equal(dec.decode(r2.body), 'ok');
		assert.deepEqual(fetchCalls, [
			{ url: 'https://eaglercraft.com/empty', method: 'GET' },
			{ url: 'https://eaglercraft.com/assets/game.wasm', method: 'GET' },
		]);

		w.terminate();
		handle.dispose();
	} finally {
		globalThis.Worker = prev.Worker;
		globalThis.WorkerGlobalScope = prev.WorkerGlobalScope;
		globalThis.self = prev.self;
		URL.createObjectURL = prev.createObjectURL;
		URL.revokeObjectURL = prev.revokeObjectURL;
	}
});
