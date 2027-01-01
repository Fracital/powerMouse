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
