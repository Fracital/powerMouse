import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w367-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const war = await import(pathToFileURL(out).href);
	return {
		war,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualAudioBuffer metadata, copyToChannel/copyFromChannel, and IndexSizeError guards', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const buf = new war.VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 100,
			sampleRate: 20000,
		});
		assert.equal(buf.numberOfChannels, 2);
		assert.equal(buf.length, 100);
		assert.equal(buf.sampleRate, 20000);
		assert.equal(buf.duration, 100 / 20000);

		const src = new Float32Array([0.25, 0.5, 0.75, 1.0]);
		buf.copyToChannel(src, 1, 10);

		const dst = new Float32Array(4);
		buf.copyFromChannel(dst, 1, 10);
		assert.deepEqual(Array.from(dst), [0.25, 0.5, 0.75, 1.0]);

		assert.equal(buf.getChannelData(1)[11], 0.5);
		assert.throws(
			() => buf.getChannelData(2),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => buf.getChannelData(-1),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => buf.copyToChannel(src, 5, 0),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => buf.copyFromChannel(dst, 5, 0),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() =>
				new war.VirtualAudioBuffer({
					numberOfChannels: 0,
					length: 10,
					sampleRate: 44100,
				}),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});
