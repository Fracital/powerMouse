import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w476-beh-'));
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

test('VirtualBaseAudioContext validates sampleRate, creates nodes, and decodes audio data', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualBaseAudioContext(2999),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualBaseAudioContext(768001),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualBaseAudioContext(NaN),
			(err) => err && err.name === 'NotSupportedError',
		);

		const ctx = new mod.VirtualBaseAudioContext(44100, 4);
		assert.equal(ctx.state, 'suspended');
		assert.equal(ctx.currentTime, 0);
		assert.equal(ctx.destination.maxChannelCount, 4);

		assert.ok(ctx.createBuffer(1, 32, 44100) instanceof mod.VirtualAudioBuffer);
		assert.ok(
			ctx.createBufferSource() instanceof mod.VirtualAudioBufferSourceNode,
		);
		assert.ok(ctx.createGain() instanceof mod.VirtualGainNode);
		assert.ok(ctx.createStereoPanner() instanceof mod.VirtualStereoPannerNode);
		assert.ok(ctx.createPanner() instanceof mod.VirtualPannerNode);
		assert.ok(ctx.createOscillator() instanceof mod.VirtualOscillatorNode);
		assert.ok(ctx.createAnalyser() instanceof mod.VirtualAnalyserNode);
		assert.ok(ctx.createBiquadFilter() instanceof mod.VirtualBiquadFilterNode);
		assert.ok(
			ctx.createScriptProcessor(256, 1, 1) instanceof
				mod.VirtualScriptProcessorNode,
		);
		assert.ok(
			ctx.createPeriodicWave([0, 0], [0, 1], { disableNormalization: true })
				._disableNormalization,
		);

		let errSeen = null;
		await assert.rejects(
			() =>
				ctx.decodeAudioData(new ArrayBuffer(0), undefined, (err) => {
					errSeen = err;
				}),
			(err) => err && err.name === 'EncodingError',
		);
		assert.equal(errSeen?.name, 'EncodingError');

		let okBuf = null;
		const fallback = await ctx.decodeAudioData(new ArrayBuffer(12), (b) => {
			okBuf = b;
		});
		assert.equal(okBuf, fallback);
		assert.equal(fallback.numberOfChannels, 1);
		assert.equal(fallback.length, 12);
		assert.equal(fallback.sampleRate, 44100);
	} finally {
		await cleanup();
	}
});
