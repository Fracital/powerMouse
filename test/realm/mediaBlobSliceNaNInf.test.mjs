import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-media-blob-slice-'));
	const out = join(tempDir, 'mdnWebAudioRtc.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnWebAudioRtc.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualMediaBlob.slice matches native Blob.slice for NaN, Infinity, and fractions', async () => {
	const blob = new mod.VirtualMediaBlob(['abcde']);
	assert.equal(blob.slice(Number.NaN, 3).size, 3);
	assert.equal(await blob.slice(Number.NaN, 3).text(), 'abc');
	assert.equal(blob.slice(0, Number.NaN).size, 0);
	assert.equal(blob.slice(0, Number.POSITIVE_INFINITY).size, 5);
	assert.equal(blob.slice(Number.NEGATIVE_INFINITY, 3).size, 3);
	assert.equal(blob.slice(0, Number.NEGATIVE_INFINITY).size, 0);
	assert.equal(blob.slice(1.9, 3.9).size, 2);
	assert.equal(await blob.slice(1.9, 3.9).text(), 'bc');
	assert.equal(await blob.slice(-2).text(), 'de');
});
