import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w411-beh-'));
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

test('VirtualAudioBuffer validates constructor options and channel copies', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() =>
				new mod.VirtualAudioBuffer({
					numberOfChannels: 0,
					length: 10,
					sampleRate: 48000,
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() =>
				new mod.VirtualAudioBuffer({
					numberOfChannels: 1,
					length: 0,
					sampleRate: 48000,
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() =>
				new mod.VirtualAudioBuffer({
					numberOfChannels: 1,
					length: 10,
					sampleRate: 1000,
				}),
			(err) => err.name === 'NotSupportedError',
		);

		const buf = new mod.VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 8,
			sampleRate: 16000,
		});
		assert.equal(buf.duration, 8 / 16000);
		assert.throws(
			() => buf.getChannelData(2),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => buf.getChannelData(-1),
			(err) => err.name === 'IndexSizeError',
		);

		buf.copyToChannel(new Float32Array([1, 2, 3, 4]), 1, 2);
		const dst = new Float32Array(4);
		buf.copyFromChannel(dst, 1, 2);
		assert.deepEqual(Array.from(dst), [1, 2, 3, 4]);

		const dstFromZero = new Float32Array(4);
		buf.copyFromChannel(dstFromZero, 1, Number.NaN);
		assert.deepEqual(Array.from(dstFromZero), [0, 0, 1, 2]);
	} finally {
		await cleanup();
	}
});

test('VirtualAudioBufferSourceNode loops buffer contents in OfflineAudioContext', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 8, 48000);
		const buf = ctx.createBuffer(1, 4, 48000);
		buf.getChannelData(0).set([0.25, 0.5, 0.75, 1]);

		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.loop = true;
		src.connect(ctx.destination);
		src.start(0);

		const rendered = await ctx.startRendering();
		assert.deepEqual(
			Array.from(rendered.getChannelData(0)),
			[0.25, 0.5, 0.75, 1, 0.25, 0.5, 0.75, 1],
		);
	} finally {
		await cleanup();
	}
});
