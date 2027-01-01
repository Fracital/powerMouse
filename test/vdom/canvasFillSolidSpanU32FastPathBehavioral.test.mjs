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

test('_rasterizeFillSolidSpan u32.fill matches clipped fallback for roundRect, arc, and bezier fills', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 200;
	const h = 140;

	const run = (draw, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		ctx.fillStyle = '#cc4488';
		draw(ctx);
		return c.getPixelBuffer();
	};

	const drawRound = (ctx) => {
		ctx.beginPath();
		ctx.roundRect(10, 10, 180, 120, 24);
		ctx.fill();
	};
	const drawArc = (ctx) => {
		ctx.beginPath();
		ctx.arc(100, 70, 60, 0, Math.PI * 2);
		ctx.fill();
	};
	const drawBezier = (ctx) => {
		ctx.beginPath();
		ctx.moveTo(20, 120);
		ctx.bezierCurveTo(60, 10, 140, 10, 180, 120);
		ctx.closePath();
		ctx.fill();
	};
	const drawEvenOdd = (ctx) => {
		ctx.beginPath();
		ctx.rect(20, 20, 120, 100);
		ctx.rect(50, 40, 60, 60);
		ctx.fill('evenodd');
	};

	assert.deepEqual(run(drawRound, false), run(drawRound, true));
	assert.deepEqual(run(drawArc, false), run(drawArc, true));
	assert.deepEqual(run(drawBezier, false), run(drawBezier, true));
	assert.deepEqual(run(drawEvenOdd, false), run(drawEvenOdd, true));
});
