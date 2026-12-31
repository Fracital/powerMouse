import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w409-beh-'));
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

async function renderPan(mod, panValue) {
	const ctx = new mod.VirtualOfflineAudioContext(2, 16, 48000);
	const buf = ctx.createBuffer(2, 16, 48000);
	buf.getChannelData(0).fill(1);
	buf.getChannelData(1).fill(1);
	const src = ctx.createBufferSource();
	src.buffer = buf;
	const panner = new mod.VirtualStereoPannerNode(ctx, { pan: panValue });
	src.connect(panner);
	panner.connect(ctx.destination);
	src.start(0);
	const out = await ctx.startRendering();
	return {
		left: out.getChannelData(0)[0],
		right: out.getChannelData(1)[0],
		pan: panner.pan.value,
	};
}

test('VirtualStereoPannerNode applies equal-power panning left, center, and right', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const left = await renderPan(mod, -1);
		assert.ok(Math.abs(left.left - 1) < 1e-4, `left.L=${left.left}`);
		assert.ok(Math.abs(left.right) < 1e-4, `left.R=${left.right}`);

		const center = await renderPan(mod, 0);
		const invSqrt2 = Math.SQRT1_2;
		assert.ok(
			Math.abs(center.left - invSqrt2) < 1e-4,
			`center.L=${center.left}`,
		);
		assert.ok(
			Math.abs(center.right - invSqrt2) < 1e-4,
			`center.R=${center.right}`,
		);

		const right = await renderPan(mod, 1);
		assert.ok(Math.abs(right.left) < 1e-4, `right.L=${right.left}`);
		assert.ok(Math.abs(right.right - 1) < 1e-4, `right.R=${right.right}`);

		const nanPan = await renderPan(mod, Number.NaN);
		assert.equal(nanPan.pan, 0);
		assert.ok(Math.abs(nanPan.left - invSqrt2) < 1e-4);
	} finally {
		await cleanup();
	}
});
