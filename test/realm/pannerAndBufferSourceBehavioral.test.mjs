import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w344-beh-'));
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

test('VirtualPannerNode defaults, options, and spatial AudioParam updates', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(2, 128, 8000);
		const panner = ctx.createPanner();
		assert.equal(panner.panningModel, 'equalpower');
		assert.equal(panner.distanceModel, 'inverse');
		assert.equal(panner.refDistance, 1);
		assert.equal(panner.maxDistance, 10000);
		assert.equal(panner.rolloffFactor, 1);
		assert.equal(panner.positionX.value, 0);
		assert.equal(panner.orientationX.value, 1);

		panner.positionX.value = 3;
		panner.positionY.value = -2;
		panner.positionZ.value = 5;
		assert.equal(panner.positionX.value, 3);
		assert.equal(panner.positionY.value, -2);
		assert.equal(panner.positionZ.value, 5);

		panner.panningModel = 'HRTF';
		panner.distanceModel = 'linear';
		panner.refDistance = 2;
		panner.maxDistance = 500;
		panner.rolloffFactor = 0.5;
		assert.equal(panner.panningModel, 'HRTF');
		assert.equal(panner.distanceModel, 'linear');
		assert.equal(panner.refDistance, 2);
		assert.equal(panner.maxDistance, 500);
		assert.equal(panner.rolloffFactor, 0.5);
	} finally {
		await cleanup();
	}
});

test('VirtualAudioBufferSourceNode offset/duration guards, double-start error, and loop render', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(1, 64, 8000);
		const buf = ctx.createBuffer(1, 8, 8000);
		buf.getChannelData(0).set([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);

		const badOff = ctx.createBufferSource();
		badOff.buffer = buf;
		assert.throws(() => badOff.start(0, -1), RangeError);
		assert.throws(() => badOff.start(0, Number.NaN), RangeError);
		assert.throws(() => badOff.start(0, 0, -0.5), RangeError);

		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.loop = true;
		src.connect(ctx.destination);
		src.start(0);
		assert.throws(
			() => src.start(0),
			(err) => err.name === 'InvalidStateError',
		);

		const rendered = await ctx.startRendering();
		const ch = rendered.getChannelData(0);
		assert.equal(ch.length, 64);
		assert.ok(Math.abs(ch[0] - 0.1) < 1e-5);
		assert.ok(Math.abs(ch[8] - 0.1) < 1e-5);
		assert.ok(Math.abs(ch[15] - 0.8) < 1e-5);
	} finally {
		await cleanup();
	}
});
