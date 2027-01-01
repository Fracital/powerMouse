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

test('getImageData single memcpy fast path matches row-by-row copy across full, vertical-clipped, partial, and negative rects', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;
	const c = new VirtualOffscreenCanvas(w, h);
	const buf = c.getPixelBuffer();
	for (let i = 0; i < buf.length; i += 4) {
		const px = i >>> 2;
		buf[i] = (px * 13) & 255;
		buf[i + 1] = (px * 29 + 7) & 255;
		buf[i + 2] = (px * 43 + 19) & 255;
		buf[i + 3] = px % 3 === 0 ? 128 : 255;
	}
	const ctx = c.getContext('2d');

	// Full canvas (single memcpy path).
	const full = ctx.getImageData(0, 0, w, h);
	assert.deepEqual(full.data, buf);

	// Full width, vertical slice with negative sy (single memcpy path with dst offset).
	const vSlice = ctx.getImageData(0, -4, w, 20);
	assert.deepEqual(
		vSlice.data.subarray(0, 4 * w * 4),
		new Uint8ClampedArray(4 * w * 4),
	);
	assert.deepEqual(
		vSlice.data.subarray(4 * w * 4),
		buf.subarray(0, 16 * w * 4),
	);

	// Full width, negative height (normalized to positive rect, single memcpy path).
	const negH = ctx.getImageData(0, 20, w, -10);
	assert.deepEqual(negH.data, buf.subarray(10 * w * 4, 20 * w * 4));

	// Partial width (row-by-row fallback).
	const sub = ctx.getImageData(8, 6, 20, 12);
	for (let row = 0; row < 12; row++) {
		const srcOff = ((6 + row) * w + 8) * 4;
		const dstOff = row * 20 * 4;
		assert.deepEqual(
			sub.data.subarray(dstOff, dstOff + 20 * 4),
			buf.subarray(srcOff, srcOff + 20 * 4),
		);
	}
});
