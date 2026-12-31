import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w414-beh-'));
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

test('VirtualPannerNode updates spatial params and emits audio_panner_set commands', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualAudioContext({
			onHostCommand: (cmd) => commands.push(cmd),
		});
		const panner = new mod.VirtualPannerNode(ctx, {
			panningModel: 'HRTF',
			distanceModel: 'linear',
			refDistance: 2,
			maxDistance: 50,
			rolloffFactor: 0.5,
			coneInnerAngle: 90,
			coneOuterAngle: 180,
			coneOuterGain: 0.25,
		});
		assert.equal(panner.panningModel, 'HRTF');
		assert.equal(panner.distanceModel, 'linear');
		assert.equal(panner.refDistance, 2);
		assert.equal(panner.maxDistance, 50);
		assert.equal(panner.rolloffFactor, 0.5);
		assert.equal(panner.coneInnerAngle, 90);
		assert.equal(panner.coneOuterAngle, 180);
		assert.equal(panner.coneOuterGain, 0.25);

		panner.setPosition(3, 4, 5);
		panner.setOrientation(0, 1, 0);
		assert.equal(panner.positionX.value, 3);
		assert.equal(panner.positionY.value, 4);
		assert.equal(panner.positionZ.value, 5);
		assert.equal(panner.orientationX.value, 0);
		assert.equal(panner.orientationY.value, 1);
		assert.equal(panner.orientationZ.value, 0);

		panner.distanceModel = 'exponential';
		panner.rolloffFactor = 2;
		const pannerCmds = commands.filter((c) => c.type === 'audio_panner_set');
		assert.ok(pannerCmds.length >= 2);
		const last = pannerCmds[pannerCmds.length - 1];
		assert.equal(last.kind, 'spatial');
		assert.equal(last.distanceModel, 'exponential');
		assert.equal(last.rolloffFactor, 2);
		assert.equal(last.positionX, 3);
		assert.equal(last.positionY, 4);
		assert.equal(last.positionZ, 5);
	} finally {
		await cleanup();
	}
});
