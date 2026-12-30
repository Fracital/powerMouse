import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let adoptWsHandoff;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-ws-handoff-fixes-'));
	const outFile = join(tempDir, 'wsHandoff.mjs');
	await esbuild.build({
		stdin: {
			contents: `export { adoptWsHandoff } from './src/vdom/wsHandoff.ts';`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	adoptWsHandoff = mod.adoptWsHandoff;
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test('adoptWsHandoff handles sync close in start() without scheduling open timer and swallows Blob rejection', async () => {
	let fallbackCalled = false;
	const closedPort = {
		onmessage: null,
		postMessage() {},
		close() {},
		start() {
			this.onmessage?.({ data: { type: 'close', reason: 'rejected' } });
		},
	};

	adoptWsHandoff(
		{ token: 'a'.repeat(32), protocol: '', bufferedFrames: [] },
		async () => closedPort,
		() => {
			assert.fail('onopen must not fire after synchronous close fallback');
		},
		() => {},
		() => {},
		() => {
			fallbackCalled = true;
			return { send() {}, close() {} };
		},
	);

	await new Promise((r) => setTimeout(r, 60));
	assert.equal(fallbackCalled, true);

	// Rejected Blob.arrayBuffer() during send must not cause an unhandled rejection.
	const openPort = {
		onmessage: null,
		postMessage() {},
		close() {},
		start() {
			this.onmessage?.({ data: { type: 'data', data: new ArrayBuffer(0) } });
		},
	};
	const handle = adoptWsHandoff(
		{ token: 'b'.repeat(32), protocol: '', bufferedFrames: [] },
		async () => openPort,
		() => {},
		() => {},
		() => {},
		() => null,
	);
	await new Promise((r) => setTimeout(r, 10));
	const badBlob = Object.create(Blob.prototype);
	badBlob.arrayBuffer = () => Promise.reject(new Error('blob revoked'));
	handle.send(badBlob);
	await new Promise((r) => setTimeout(r, 20));
	handle.close(1000, 'done');
});
