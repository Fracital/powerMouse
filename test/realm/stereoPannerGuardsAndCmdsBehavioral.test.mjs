import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w469-beh-'));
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

test('VirtualStereoPannerNode validates pan options, clamps, and emits host commands', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualOfflineAudioContext(2, 64, 48000);
		ctx._emitHostCommand = (cmd) => commands.push(cmd);

		const def = new mod.VirtualStereoPannerNode(ctx, null);
		assert.equal(def.pan.value, 0);
		assert.equal(commands.length, 0);

		const nanNode = new mod.VirtualStereoPannerNode(ctx, { pan: NaN });
		assert.equal(nanNode.pan.value, 0);
		assert.equal(commands.length, 1);
		assert.equal(commands[0].type, 'audio_panner_set');
		assert.equal(commands[0].kind, 'stereo');
		assert.equal(commands[0].pan, 0);

		const clamped = new mod.VirtualStereoPannerNode(ctx, { pan: 2.5 });
		assert.equal(clamped.pan.value, 1);
		assert.equal(commands[1].pan, 1);

		clamped.pan.setValueAtTime(-1, 0.25);
		assert.equal(commands[2].method, 'setValueAtTime');
		assert.equal(commands[2].pan, -1);
		assert.equal(commands[2].time, 0.25);
	} finally {
		await cleanup();
	}
});

test('VirtualStereoPannerNode renders hard-left and hard-right equal-power pan', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(2, 64, 8000);
		const buf = ctx.createBuffer(2, 64, 8000);
		buf.getChannelData(0).fill(1);
		buf.getChannelData(1).fill(1);

		const src = ctx.createBufferSource();
		src.buffer = buf;

		const panner = ctx.createStereoPanner();
		panner.pan.setValueAtTime(-1, 0);
		panner.pan.setValueAtTime(1, 0.004);

		src.connect(panner);
		panner.connect(ctx.destination);
		src.start(0);

		const rendered = await ctx.startRendering();
		const L = rendered.getChannelData(0);
		const R = rendered.getChannelData(1);

		assert.ok(Math.abs(L[0] - 1) < 1e-5);
		assert.ok(Math.abs(R[0]) < 1e-5);
		assert.ok(Math.abs(L[63]) < 1e-5);
		assert.ok(Math.abs(R[63] - 1) < 1e-5);
	} finally {
		await cleanup();
	}
});
