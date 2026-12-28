import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import WebSocket, { WebSocketServer } from 'ws';

let tmpDir;
let smartOffload;
let rwClient;
let wire;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-rw-test-'));
	const smartOffloadOut = join(tmpDir, 'smartOffload.mjs');
	const clientOut = join(tmpDir, 'remoteWorkerClient.mjs');
	const wireOut = join(tmpDir, 'WireProtocol.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/smartOffload.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: smartOffloadOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: ['src/vdom/remoteWorkerClient.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: clientOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: ['src/vdom/WireProtocol.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wireOut,
			logLevel: 'silent',
		}),
	]);

	smartOffload = await import(pathToFileURL(smartOffloadOut).href);
	rwClient = await import(pathToFileURL(clientOut).href);
	wire = await import(pathToFileURL(wireOut).href);
});

after(() => {
	if (tmpDir) {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

function toArrayBuffer(data) {
	if (data instanceof ArrayBuffer) return data;
	if (ArrayBuffer.isView(data)) {
		const copy = new Uint8Array(data.byteLength);
		copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		return copy.buffer;
	}
	return null;
}

async function listenServer(server) {
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const addr = server.address();
	return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server) {
	await new Promise((resolve) => server.close(() => resolve()));
}

test('RafLoopDetector triggers once per navigation after threshold in window', async () => {
	assert.equal(
		typeof smartOffload.RafLoopDetector,
		'function',
		'RafLoopDetector should be exported from src/vdom/smartOffload.ts',
	);
	const detector = new smartOffload.RafLoopDetector(80, 3);
	const tabId = 'tab-raf-1';

	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, true);
	// Should fire only once per navigation
	assert.equal(detector.recordRaf(tabId).triggered, false);

	// Reset allows triggering again on a new navigation
	detector.reset(tabId);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	await new Promise((r) => setTimeout(r, 110)); // outside 80ms window
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, true);
});

test('RafLoopDetector requires sustained >1s rAF loop by default and rejects brief bursts or gaps', () => {
	const detector = new smartOffload.RafLoopDetector();
	const tabId = 'tab-sustained-raf';
	const t0 = 1_000_000;

	// Brief burst (< 1s): 25 frames in 400ms must NOT trigger
	for (let i = 0; i < 25; i++) {
		assert.equal(detector.recordRaf(tabId, t0 + i * 16).triggered, false);
	}

	// Gap > maxGapMs (250ms) resets the streak
	assert.equal(detector.recordRaf(tabId, t0 + 1100).triggered, false);
	assert.equal(detector.recordRaf(tabId, t0 + 1100).durationMs, 0);

	// Sustained loop running every 50ms for >= 1000ms (21 frames = 1000ms) MUST trigger
	let triggered = false;
	for (let i = 1; i <= 21; i++) {
		const res = detector.recordRaf(tabId, t0 + 1100 + i * 50);
		if (res.triggered) {
			triggered = true;
			assert.ok(res.durationMs >= 1000);
		}
	}
	assert.equal(triggered, true);
});

test('VdomWorkerRuntime emits MIGRATE_TO_REMOTE when offloaded rAF loop goes idle', async () => {
	const vdom = await import('../../dist/vdom.mjs');
	const messages = [];
	const rt = new vdom.VdomWorkerRuntime((frame) => {
		if (frame && typeof frame === 'object' && frame.byteLength) {
			messages.push(wire.decodeWireFrame(frame));
		}
	});
	try {
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'return-tab-1',
				origin: 'https://example.test',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.LOAD_HTML, {
				tabId: 'return-tab-1',
				url: 'https://example.test/game',
				html: '<!doctype html><html><body><p>Done</p></body></html>',
				initialCookies: 'sid=abc123',
				offloadedFromRemote: true,
				rafMinHoldMs: 100,
				rafIdleReturnMs: 150,
			}),
		);
		await new Promise((r) => setTimeout(r, 900));
		const ret = messages.find(
			(m) =>
				m.opcode === wire.WIRE_OP.CUSTOM &&
				m.payload?.kind === 'MIGRATE_TO_REMOTE',
		);
		assert.ok(ret, 'expected MIGRATE_TO_REMOTE after offloaded rAF idle');
		assert.equal(ret.payload.reason, 'raf-idle');
		assert.equal(ret.payload.snapshot?.url, 'https://example.test/game');
		assert.equal(ret.payload.snapshot?.cookies, 'sid=abc123');
	} finally {
		rt.dispose();
	}
});

test('VdomWorkerRuntime INIT succeeds and childless childNodes exposes item() without throwing', async () => {
	const vdom = await import('../../dist/vdom.mjs');
	const messages = [];
	const rt = new vdom.VdomWorkerRuntime((frame) => {
		if (frame && typeof frame === 'object' && frame.byteLength) {
			messages.push(wire.decodeWireFrame(frame));
		}
	});
	try {
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'childnodes-empty-1',
				origin: 'https://example.test',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.LOAD_HTML, {
				tabId: 'childnodes-empty-1',
				url: 'https://example.test/empty',
				html: '<!doctype html><html><body><div id="leaf"></div></body></html>',
			}),
		);
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.EVAL, {
				tabId: 'childnodes-empty-1',
				requestId: 'leaf-childnodes',
				code: `(() => {
					const el = document.getElementById('leaf');
					const list = el.childNodes;
					const kids = el.children;
					return (
						list.length +
						'|' +
						typeof list.item +
						'|' +
						list.item(0) +
						'|' +
						kids.length +
						'|' +
						typeof kids.namedItem +
						'|' +
						kids.namedItem('missing')
					);
				})()`,
			}),
		);
		const errors = messages.filter((m) => m.opcode === wire.WIRE_OP.ERROR);
		assert.deepEqual(
			errors,
			[],
			'expected no WIRE_OP.ERROR during INIT/LOAD_HTML/EVAL',
		);
		const evalRes = messages.find(
			(m) =>
				m.opcode === wire.WIRE_OP.EVAL_RESULT &&
				m.payload?.requestId === 'leaf-childnodes',
		);
		assert.ok(evalRes, 'expected EVAL_RESULT for leaf-childnodes');
		assert.equal(evalRes.payload.ok, true);
		assert.equal(evalRes.payload.value, '0|function|null|0|function|null');
	} finally {
		rt.dispose();
	}
});

test('WorkerPool.evictDeadSlot clears tab record so re-acquire succeeds', async () => {
	const vdom = await import('../../dist/vdom.mjs');
	const makeWorker = () => ({
		postMessage() {},
		addEventListener() {},
		removeEventListener() {},
		terminate() {},
	});
	const pool = new vdom.WorkerPool({ workerFactory: makeWorker });
	try {
		pool.acquire('tab-evict-1', 'https://discord.com', { dedicated: true });
		assert.equal(pool.evictDeadSlot('tab-evict-1', new Error('boom')), true);
		const reacquired = pool.acquire('tab-evict-1', 'https://google.com', {
			dedicated: true,
		});
		assert.ok(reacquired);
		assert.equal(reacquired.tabId, 'tab-evict-1');
	} finally {
		pool.dispose();
	}
});

test('RemoteWorkerClient preserves binary WS_EVENT and resource ArrayBuffer payloads over postMessage', async () => {
	const received = [];
	const rwHttpServer = createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});
	const wss = new WebSocketServer({ noServer: true });
	wss.on('connection', (ws) => {
		ws.on('message', (raw, isBinary) => {
			received.push({ raw, isBinary });
		});
	});
	rwHttpServer.on('upgrade', (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit('connection', ws, req);
		});
	});

	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	const expectedBytes = new Uint8Array([
		0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42, 0x13,
	]);

	let client;
	try {
		client = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'binary-ws-event-test',
			WebSocketImpl: WebSocket,
		});

		// 1. Pre-encoded WIRE_OP.WS_EVENT frame (ShadowFrame.sendWsEventToWorker path).
		const ab1 = expectedBytes.slice().buffer;
		const encodedFrame = wire.encodeWireFrame(wire.WIRE_OP.WS_EVENT, {
			type: 'message',
			wsId: 1,
			data: ab1,
		});
		client.postMessage(encodedFrame, [encodedFrame]);

		// 2. Plain object with ArrayBuffer (RemoteWorkerClient.postMessage fallback).
		const ab2 = expectedBytes.slice().buffer;
		client.postMessage(
			{
				opcode: wire.WIRE_OP.WS_EVENT,
				tabId: 'tab-ws-bin',
				type: 'message',
				wsId: 2,
				data: ab2,
			},
			[ab2],
		);

		// 3. Tab-wrapped plain object with ArrayBufferView (Uint8Array).
		const u8 = expectedBytes.slice();
		client.postMessage({
			__stompTabId: 'tab-ws-bin',
			data: {
				opcode: wire.WIRE_OP.WS_EVENT,
				tabId: 'tab-ws-bin',
				type: 'message',
				wsId: 3,
				data: u8,
			},
		});

		// 4. Plain object carrying binary bytes field (FETCH_RESOURCE_RESULT).
		const ab4 = expectedBytes.slice().buffer;
		client.postMessage(
			{
				type: 'FETCH_RESOURCE_RESULT',
				kind: 'FETCH_RESOURCE_RESULT',
				requestId: 99,
				ok: true,
				bytes: ab4,
			},
			[ab4],
		);

		const deadline = Date.now() + 3000;
		while (received.length < 4 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(received.length, 4, 'expected all 4 binary frames on server');

		for (let i = 0; i < 4; i++) {
			assert.equal(
				received[i].isBinary,
				true,
				`frame ${i} must arrive as binary, not JSON text`,
			);
			const buf = toArrayBuffer(received[i].raw);
			assert.ok(buf, `frame ${i} must convert to ArrayBuffer`);
			const decoded = wire.decodeWireFrame(buf);
			if (i < 3) {
				assert.equal(decoded.opcode, wire.WIRE_OP.WS_EVENT);
				assert.equal(decoded.payload.type, 'message');
				assert.equal(decoded.payload.wsId, i + 1);
				assert.ok(
					decoded.payload.data instanceof Uint8Array,
					`frame ${i} payload.data must be Uint8Array, not {}`,
				);
				assert.deepEqual(
					Array.from(decoded.payload.data),
					Array.from(expectedBytes),
				);
			} else {
				assert.equal(decoded.opcode, wire.WIRE_OP.CUSTOM);
				assert.equal(decoded.payload.type, 'FETCH_RESOURCE_RESULT');
				assert.equal(decoded.payload.requestId, 99);
				assert.ok(decoded.payload.bytes instanceof Uint8Array);
				assert.deepEqual(
					Array.from(decoded.payload.bytes),
					Array.from(expectedBytes),
				);
			}
		}
	} finally {
		client?.terminate();
		wss.close();
		await closeServer(rwHttpServer);
	}
});
