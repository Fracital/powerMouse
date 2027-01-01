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

test('_rasterizeStrokeSegment opaque u32 fast path matches clipped fallback for butt, square, and round caps', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	const run = (cap, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		ctx.strokeStyle = '#3399ee';
		ctx.lineWidth = 6;
		ctx.lineCap = cap;
		ctx.beginPath();
		ctx.moveTo(20, 20);
		ctx.lineTo(140, 30);
		ctx.lineTo(130, 100);
		ctx.lineTo(25, 90);
		ctx.closePath();
		ctx.stroke();
		return c.getPixelBuffer();
	};

	assert.deepEqual(run('butt', false), run('butt', true));
	assert.deepEqual(run('square', false), run('square', true));
	assert.deepEqual(run('round', false), run('round', true));
});

test('_rasterizeStrokeSegment opaque u32 fast path honors partial clipMask for butt and square caps', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	for (const cap of ['butt', 'square']) {
		const fastCanvas = new VirtualOffscreenCanvas(w, h);
		const fastCtx = fastCanvas.getContext('2d');
		fastCtx.fillStyle = '#102030';
		fastCtx.fillRect(0, 0, w, h);
		fastCtx.beginPath();
		fastCtx.rect(40, 20, 80, 65);
		fastCtx.clip();
		fastCtx.strokeStyle = '#3399ee';
		fastCtx.lineWidth = 6;
		fastCtx.lineCap = cap;
		fastCtx.beginPath();
		fastCtx.moveTo(15, 25);
		fastCtx.lineTo(145, 35);
		fastCtx.lineTo(135, 105);
		fastCtx.lineTo(20, 95);
		fastCtx.closePath();
		fastCtx.stroke();

		const refCanvas = new VirtualOffscreenCanvas(w, h);
		const refCtx = refCanvas.getContext('2d');
		refCtx.fillStyle = '#102030';
		refCtx.fillRect(0, 0, w, h);
		refCtx.beginPath();
		refCtx.rect(40, 20, 80, 65);
		refCtx.clip();
		refCtx.strokeStyle = '#3399ee';
		refCtx.lineWidth = 6;
		refCtx.lineCap = cap;
		refCtx.globalCompositeOperation = 'source-atop';
		refCtx.beginPath();
		refCtx.moveTo(15, 25);
		refCtx.lineTo(145, 35);
		refCtx.lineTo(135, 105);
		refCtx.lineTo(20, 95);
		refCtx.closePath();
		refCtx.stroke();

		const fastBuf = fastCanvas.getPixelBuffer();
		assert.deepEqual(fastBuf, refCanvas.getPixelBuffer());

		// Outside clip rect remains background color (#102030).
		for (let py = 0; py < h; py++) {
			for (let px = 0; px < w; px++) {
				if (px < 40 || px >= 120 || py < 20 || py >= 85) {
					const off = (py * w + px) * 4;
					assert.equal(fastBuf[off], 0x10);
					assert.equal(fastBuf[off + 1], 0x20);
					assert.equal(fastBuf[off + 2], 0x30);
					assert.equal(fastBuf[off + 3], 0xff);
				}
			}
		}
	}
});
