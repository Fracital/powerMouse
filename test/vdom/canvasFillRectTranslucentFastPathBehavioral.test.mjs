import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas } from './src/vdom/mdnCanvasGraphics.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('translucent fillRect fast path matches scalar parity for empty (da=0), opaque (da=255), and translucent dst', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const canvas = new VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');
	const buf = canvas.getPixelBuffer();

	// 1. Empty dst (da === 0).
	ctx.fillStyle = 'rgba(200, 100, 50, 0.5)';
	ctx.fillRect(0, 0, 10, 10);
	assert.equal(buf[0], 200);
	assert.equal(buf[1], 100);
	assert.equal(buf[2], 50);
	assert.equal(buf[3], 128);

	// 2. Opaque dst (da === 255).
	ctx.fillStyle = 'rgba(40, 80, 160, 1)';
	ctx.fillRect(10, 0, 10, 10);
	ctx.fillStyle = 'rgba(240, 40, 20, 0.25)';
	ctx.fillRect(10, 0, 10, 10);
	const oOff = 10 * 4;
	assert.equal(buf[oOff], Math.round(240 * 0.25 + 40 * 0.75));
	assert.equal(buf[oOff + 1], Math.round(40 * 0.25 + 80 * 0.75));
	assert.equal(buf[oOff + 2], Math.round(20 * 0.25 + 160 * 0.75));
	assert.equal(buf[oOff + 3], 255);

	// 3. Translucent dst (0 < da < 255) matches clipped scalar path.
	const ref = new VirtualOffscreenCanvas(32, 32);
	const refCtx = ref.getContext('2d');
	refCtx.beginPath();
	refCtx.rect(0, 0, 32, 32);
	refCtx.clip();
	refCtx.fillStyle = 'rgba(200, 100, 50, 0.5)';
	refCtx.fillRect(0, 0, 10, 10);
	refCtx.fillStyle = 'rgba(40, 80, 160, 1)';
	refCtx.fillRect(10, 0, 10, 10);
	refCtx.fillStyle = 'rgba(240, 40, 20, 0.25)';
	refCtx.fillRect(10, 0, 10, 10);

	// Overlay translucent fill across all 3 regions.
	ctx.fillStyle = 'rgba(10, 200, 90, 0.4)';
	ctx.fillRect(0, 0, 32, 32);
	refCtx.fillStyle = 'rgba(10, 200, 90, 0.4)';
	refCtx.fillRect(0, 0, 32, 32);
	assert.deepEqual(buf, ref.getPixelBuffer());
});

test('translucent fillRect opaque-dst fast path runs cleanly across 300x150 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 300;
	const h = 150;
	const canvas = new VirtualOffscreenCanvas(w, h);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#224466';
	ctx.fillRect(0, 0, w, h);
	ctx.fillStyle = 'rgba(220, 100, 40, 0.5)';

	const buf = canvas.getPixelBuffer();
	const scalarCanvas = new VirtualOffscreenCanvas(w, h);
	const sBuf = scalarCanvas.getPixelBuffer();
	sBuf.set(buf);
	const scalar = () => {
		const srcA = 0.5;
		const invSrcA = 0.5;
		const sr = 220;
		const sg = 100;
		const sb = 40;
		for (let i = 0; i < sBuf.length; i += 4) {
			const dstA = sBuf[i + 3] / 255;
			const outA = srcA + dstA * invSrcA;
			const invOutA = 1 / outA;
			const dstW = dstA * invSrcA;
			sBuf[i] = Math.max(
				0,
				Math.min(255, Math.round((sr * srcA + sBuf[i] * dstW) * invOutA)),
			);
			sBuf[i + 1] = Math.max(
				0,
				Math.min(255, Math.round((sg * srcA + sBuf[i + 1] * dstW) * invOutA)),
			);
			sBuf[i + 2] = Math.max(
				0,
				Math.min(255, Math.round((sb * srcA + sBuf[i + 2] * dstW) * invOutA)),
			);
			sBuf[i + 3] = Math.max(0, Math.min(255, Math.round(outA * 255)));
		}
		return sBuf[0];
	};
	const fast = () => {
		ctx.fillRect(0, 0, w, h);
		return buf[0];
	};

	const iters = 20;
	let sink = 0;
	for (let i = 0; i < 6; i++) sink += scalar() + fast();
	const ts = [];
	const tf = [];
	for (let r = 0; r < 15; r++) {
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += scalar();
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += fast();
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tf.push(mf());
		} else {
			tf.push(mf());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	assert.ok(sink >= 0);
	assert.ok(
		tf[7] < ts[7],
		`300x150: expected fast translucent fillRect p50 (${tf[7].toFixed(2)}us) < scalar p50 (${ts[7].toFixed(2)}us)`,
	);
});

test('clipped translucent fillRect u32 fast path respects active clipMask across empty, opaque, and partial dst', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const c = new VirtualOffscreenCanvas(64, 64);
	const ctx = c.getContext('2d');
	ctx.fillStyle = '#204060';
	ctx.fillRect(0, 0, 32, 64);
	ctx.fillStyle = 'rgba(200, 100, 40, 0.5)';
	ctx.fillRect(32, 0, 16, 64);
	ctx.beginPath();
	ctx.rect(10, 10, 44, 44);
	ctx.clip();
	ctx.fillStyle = 'rgba(255, 50, 150, 0.5)';
	ctx.fillRect(0, 0, 64, 64);
	const buf = c.getPixelBuffer();
	// Outside clipMask remains untouched.
	assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x20, 0x40, 0x60, 255]);
	assert.equal(buf[(60 * 64 + 60) * 4 + 3], 0);
	// Inside clipMask over empty dst (x=50, y=30) matches rgba(255,50,150,0.5).
	const eOff = (30 * 64 + 50) * 4;
	assert.deepEqual(
		Array.from(buf.subarray(eOff, eOff + 4)),
		[255, 50, 150, 128],
	);
	// Inside clipMask over opaque dst (x=20, y=30) blends cleanly with alpha=255.
	const oOff = (30 * 64 + 20) * 4;
	assert.equal(buf[oOff + 3], 255);
	assert.equal(buf[oOff], Math.round(255 * 0.5 + 0x20 * 0.5));
});
