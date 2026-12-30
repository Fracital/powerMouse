import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w399-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: `
				export { VirtualFileReader } from './src/realm/mdnWave3Platform.ts';
				export { VirtualBlob } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function waitLoadEnd(reader) {
	return new Promise((resolve) => {
		reader.onloadend = () => resolve(reader.result);
	});
}

test('VirtualFileReader supports binary string, data URL, arrayBuffer copy, and text', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const reader = new mod.VirtualFileReader();
		assert.equal(reader.readyState, mod.VirtualFileReader.EMPTY);
		assert.equal(reader.result, null);

		const blob = new mod.VirtualBlob([new Uint8Array([65, 66, 67])]);
		const p1 = waitLoadEnd(reader);
		reader.readAsBinaryString(blob);
		assert.equal(reader.readyState, mod.VirtualFileReader.LOADING);
		assert.throws(
			() => reader.readAsText(blob),
			(err) => err.name === 'InvalidStateError',
		);
		assert.equal(await p1, 'ABC');
		assert.equal(reader.readyState, mod.VirtualFileReader.DONE);

		const p2 = waitLoadEnd(reader);
		reader.readAsDataURL(blob);
		assert.equal(await p2, 'data:application/octet-stream;base64,QUJD');

		const p3 = waitLoadEnd(reader);
		reader.readAsArrayBuffer(blob);
		const buf = await p3;
		assert.ok(buf instanceof ArrayBuffer);
		assert.deepEqual(Array.from(new Uint8Array(buf)), [65, 66, 67]);

		const p4 = waitLoadEnd(reader);
		reader.readAsText(
			new mod.VirtualBlob(['hello world'], { type: 'text/plain' }),
		);
		assert.equal(await p4, 'hello world');
	} finally {
		await cleanup();
	}
});

test('VirtualFileReader guards non-Blob and handles abort in LOADING and DONE states', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const reader = new mod.VirtualFileReader();
		assert.throws(() => reader.readAsText('not-a-blob'), TypeError);

		const events = [];
		reader.onabort = () => events.push('abort');
		reader.onloadend = () => events.push('loadend');

		// Abort while EMPTY emits no events.
		reader.abort();
		assert.deepEqual(events, []);

		// Abort while LOADING emits abort + loadend and leaves result null.
		reader.readAsText(new mod.VirtualBlob(['pending']));
		reader.abort();
		assert.equal(reader.readyState, mod.VirtualFileReader.DONE);
		assert.equal(reader.result, null);
		assert.deepEqual(events, ['abort', 'loadend']);

		// Let any queued microtask settle; aborted read must not overwrite result.
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(reader.result, null);
		assert.deepEqual(events, ['abort', 'loadend']);
	} finally {
		await cleanup();
	}
});
