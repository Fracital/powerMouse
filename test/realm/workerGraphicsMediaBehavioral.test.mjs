import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadGma() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-gma-beh-'));
	const out = path.join(dir, 'gma.mjs');
	await build({
		entryPoints: ['src/vdom/WorkerGraphicsMediaApis.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const gma = await import(pathToFileURL(out).href);
	return { gma, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('webGL2OffsetView clamps negative, NaN, and overflowing offsets/lengths', async () => {
	const { gma, cleanup } = await loadGma();
	try {
		const f32 = new Float32Array([1, 2, 3, 4, 5]);
		assert.deepEqual(Array.from(gma.webGL2OffsetView(f32, 2, 2)), [3, 4]);
		assert.deepEqual(Array.from(gma.webGL2OffsetView(f32, -5, 2)), [1, 2]);
		assert.deepEqual(Array.from(gma.webGL2OffsetView(f32, NaN, 3)), [1, 2, 3]);
		assert.deepEqual(Array.from(gma.webGL2OffsetView(f32, 99, 5)), []);

		const dv = new DataView(new Uint8Array([10, 20, 30, 40]).buffer);
		const subDv = gma.webGL2OffsetView(dv, 1, 2);
		assert.equal(subDv instanceof DataView, true);
		assert.equal(subDv.byteLength, 2);
		assert.equal(subDv.getUint8(0), 20);
		assert.equal(subDv.getUint8(1), 30);

		const clampedDv = gma.webGL2OffsetView(dv, 3, 10);
		assert.equal(clampedDv.byteLength, 1);
		assert.equal(clampedDv.getUint8(0), 40);
	} finally {
		await cleanup();
	}
});

test('VirtualMediaSource.isTypeSupported respects host codec table and empty input', async () => {
	const { gma, cleanup } = await loadGma();
	try {
		assert.equal(gma.VirtualMediaSource.isTypeSupported(''), false);
		gma.setHostMseCodecs({
			'video/mp4; codecs="avc1.42E01E"': true,
			'video/webm; codecs="vp9"': false,
		});
		assert.equal(
			gma.VirtualMediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
			true,
		);
		assert.equal(
			gma.VirtualMediaSource.isTypeSupported('video/webm; codecs="vp9"'),
			false,
		);
		gma.setHostMseCodecs(null);
	} finally {
		await cleanup();
	}
});

test('VirtualVisualViewport reads dynamic dimensions and handles event listeners', async () => {
	const { gma, cleanup } = await loadGma();
	try {
		let w = 800;
		let h = 600;
		const vv = new gma.VirtualVisualViewport(
			() => w,
			() => h,
		);
		assert.equal(vv.width, 800);
		assert.equal(vv.height, 600);
		assert.equal(vv.scale, 1);
		let resized = 0;
		vv.onresize = () => {
			resized += 1;
		};
		w = 1024;
		h = 768;
		assert.equal(vv.width, 1024);
		assert.equal(vv.height, 768);
		vv.dispatchEvent(new Event('resize'));
		assert.equal(resized, 1);
	} finally {
		await cleanup();
	}
});
