import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w481-beh-'));
	const out = path.join(dir, 'war.mjs');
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

test('VirtualMediaBlob copies bytes/arrayBuffer, lowercases type, and VirtualBlobEvent sets timecode', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const empty = new mod.VirtualMediaBlob();
		assert.equal(empty.size, 0);
		assert.equal(empty.type, '');
		assert.equal(await empty.text(), '');

		const src = new Uint8Array([65, 66, 67]);
		const blob = new mod.VirtualMediaBlob([src, 'de'], 'Audio/WebM');
		src[0] = 90;
		assert.equal(blob.size, 5);
		assert.equal(blob.type, 'audio/webm');
		assert.equal(await blob.text(), 'ABCde');

		const b = await blob.bytes();
		assert.deepEqual(Array.from(b), [65, 66, 67, 100, 101]);
		b[0] = 0;
		assert.equal((await blob.bytes())[0], 65);

		const ab = await blob.arrayBuffer();
		new Uint8Array(ab)[0] = 0;
		assert.equal(new Uint8Array(await blob.arrayBuffer())[0], 65);

		const sub = blob.slice(-2, undefined, 'Text/Plain');
		assert.equal(sub.type, 'text/plain');
		assert.equal(await sub.text(), 'de');

		const before = Date.now();
		const evDefault = new mod.VirtualBlobEvent('dataavailable', { data: blob });
		const after = Date.now();
		assert.equal(evDefault.type, 'dataavailable');
		assert.equal(evDefault.data, blob);
		assert.ok(evDefault.timecode >= before && evDefault.timecode <= after);

		const evExplicit = new mod.VirtualBlobEvent('dataavailable', {
			data: sub,
			timecode: 42,
		});
		assert.equal(evExplicit.timecode, 42);
	} finally {
		await cleanup();
	}
});
