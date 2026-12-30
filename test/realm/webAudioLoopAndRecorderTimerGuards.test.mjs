import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-audio-guards-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualMediaRecorder.start clamps overflowing timeslice to 0x7fffffff', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const stream = new mod.VirtualMediaStream();
		const rec = new mod.VirtualMediaRecorder(stream);
		let chunks = 0;
		rec.addEventListener('dataavailable', () => {
			chunks += 1;
		});
		rec.start(1e15);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(chunks, 0);
		rec.stop();
	} finally {
		await cleanup();
	}
});
