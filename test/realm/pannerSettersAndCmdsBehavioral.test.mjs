import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w474-beh-'));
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

test('VirtualPannerNode defaults, setPosition/setOrientation, and property setters emit spatial commands', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualOfflineAudioContext(2, 64, 48000);
		ctx._emitHostCommand = (cmd) => commands.push(cmd);

		const p = new mod.VirtualPannerNode(ctx, null);
		assert.equal(p.panningModel, 'equalpower');
		assert.equal(p.distanceModel, 'inverse');
		assert.equal(p.refDistance, 1);
		assert.equal(p.maxDistance, 10000);
		assert.equal(p.rolloffFactor, 1);
		assert.equal(p.coneInnerAngle, 360);
		assert.equal(p.coneOuterAngle, 360);
		assert.equal(p.coneOuterGain, 0);
		assert.equal(p.positionX.value, 0);
		assert.equal(p.orientationX.value, 1);
		assert.equal(commands.length, 0);

		p.setPosition(3, 4, -5);
		assert.equal(p.positionX.value, 3);
		assert.equal(p.positionY.value, 4);
		assert.equal(p.positionZ.value, -5);
		assert.equal(commands.length, 3);
		assert.equal(commands[2].type, 'audio_panner_set');
		assert.equal(commands[2].kind, 'spatial');
		assert.equal(commands[2].positionZ, -5);

		p.setOrientation(0, 1, 0);
		assert.equal(p.orientationX.value, 0);
		assert.equal(p.orientationY.value, 1);
		assert.equal(p.orientationZ.value, 0);

		p.panningModel = 'HRTF';
		p.distanceModel = 'linear';
		p.refDistance = 2;
		p.maxDistance = 500;
		p.rolloffFactor = 0.5;
		p.coneInnerAngle = 90;
		p.coneOuterAngle = 180;
		p.coneOuterGain = 0.2;

		const last = commands[commands.length - 1];
		assert.equal(last.panningModel, 'HRTF');
		assert.equal(last.distanceModel, 'linear');
		assert.equal(last.refDistance, 2);
		assert.equal(last.maxDistance, 500);
		assert.equal(last.rolloffFactor, 0.5);
		assert.equal(last.coneInnerAngle, 90);
		assert.equal(last.coneOuterAngle, 180);
		assert.equal(last.coneOuterGain, 0.2);
	} finally {
		await cleanup();
	}
});
