import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-frame-bridge-fixes-'));
	const outFile = join(tempDir, 'frameBridge.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { FrameMessageRouter } from './src/vdom/FrameBridge.ts';
				export { encodeWireFrame, WIRE_MAGIC_0, WIRE_MAGIC_1, WIRE_VERSION, WIRE_OP } from './src/vdom/WireProtocol.ts';
			`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test('FrameMessageRouter detaches on synchronous PORT_DISCONNECT during start() and drops corrupt wire frames', () => {
	const {
		FrameMessageRouter,
		encodeWireFrame,
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		WIRE_VERSION,
		WIRE_OP,
	} = mod;

	const router = new FrameMessageRouter({ localOrigin: 'https://a.example' });
	try {
		const listeners = new Set();
		let closed = false;
		const disconnectFrame = encodeWireFrame(WIRE_OP.PORT_DISCONNECT, {
			peerTabId: 'peer-1',
		});
		const syncDisconnectPort = {
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') listeners.add(fn);
			},
			removeEventListener(type, fn) {
				if (type === 'message') listeners.delete(fn);
			},
			start() {
				for (const fn of Array.from(listeners)) {
					fn({ data: disconnectFrame, ports: [] });
				}
			},
			close() {
				closed = true;
			},
		};

		router.attachPort('peer-1', 'https://b.example', syncDisconnectPort);
		assert.equal(router.peerCount, 0);
		assert.equal(router.getPeer('peer-1'), null);
		assert.equal(closed, true);

		const received = [];
		router.addEventListener('message', (ev) => received.push(ev.data));
		let handler;
		const corruptPort = {
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') handler = fn;
			},
			removeEventListener() {},
			start() {},
			close() {},
		};
		router.attachPort('peer-2', 'https://b.example', corruptPort);
		const corrupt = new Uint8Array(12);
		corrupt[0] = WIRE_MAGIC_0;
		corrupt[1] = WIRE_MAGIC_1;
		corrupt[2] = WIRE_VERSION;
		corrupt[4] = WIRE_OP.POST_MESSAGE;
		corrupt[8] = 99;
		assert.doesNotThrow(() => handler({ data: corrupt, ports: [] }));
		assert.equal(received.length, 0);
		assert.equal(router.handleWorkerMessage(corrupt, []), false);
	} finally {
		router.dispose();
	}
});
