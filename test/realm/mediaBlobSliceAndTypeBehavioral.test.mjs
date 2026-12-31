import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w584-beh-'));
	const out = path.join(dir, 'audio.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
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

test('VirtualMediaBlob copies inputs/outputs, lowercases type, and normalizes slice bounds', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const raw = new Uint8Array([0x2d, 0x31]); // "-1"
		const blob = new mod.VirtualMediaBlob(['ab', raw, 'cd'], 'AUDIO/WebM');
		raw[0] = 0x78; // mutate original input

		assert.equal(blob.type, 'audio/webm');
		assert.equal(blob.size, 6);
		assert.equal(await blob.text(), 'ab-1cd');

		// returned bytes() and arrayBuffer() are defensive copies
		const bView = await blob.bytes();
		bView[0] = 0x5a;
		const ab = await blob.arrayBuffer();
		new Uint8Array(ab)[1] = 0x5a;
		assert.equal(await blob.text(), 'ab-1cd');

		// slice normalization
		const neg = blob.slice(-3, -1, 'TEXT/Plain');
		assert.equal(neg.type, 'text/plain');
		assert.equal(await neg.text(), '1c');

		assert.equal(await blob.slice(NaN, 2).text(), 'ab');
		assert.equal(await blob.slice(4, Infinity).text(), 'cd');
		assert.equal(await blob.slice(-Infinity, 2).text(), 'ab');
		assert.equal(await blob.slice(4, 2).text(), '');
		assert.equal(blob.slice(99, 100).size, 0);

		// VirtualBlobEvent keeps data and defaults timecode
		const ev = new mod.VirtualBlobEvent('dataavailable', { data: neg });
		assert.equal(ev.data, neg);
		assert.equal(typeof ev.timecode, 'number');
		const ev2 = new mod.VirtualBlobEvent('dataavailable', {
			data: neg,
			timecode: 42,
		});
		assert.equal(ev2.timecode, 42);
	} finally {
		await cleanup();
	}
});
