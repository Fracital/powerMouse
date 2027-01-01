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

test('translucent fill() _rasterizeFillSolidSpan u32 fast path matches _blendPixel across roundRect, evenodd, empty/opaque/partial dst, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;

	for (const { rule, clip } of [
		{ rule: 'nonzero', clip: false },
		{ rule: 'evenodd', clip: false },
		{ rule: 'nonzero', clip: true },
		{ rule: 'evenodd', clip: true },
	]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			// Empty left, opaque middle, partial alpha right
			ctx.fillStyle = '#183048';
			ctx.fillRect(50, 0, 50, h);
			ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
			ctx.fillRect(100, 0, 50, h);
			if (clip) {
				ctx.beginPath();
				ctx.rect(20, 14, 110, 72);
				ctx.clip();
			}
			ctx.fillStyle = 'rgba(40, 180, 240, 0.5)';
			ctx.globalAlpha = 0.8;
			ctx.beginPath();
			ctx.roundRect(10, 10, 130, 80, 16);
			ctx.rect(45, 30, 60, 40);
			if (useRef) {
				const orig = ctx._state.fillColor;
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					rule,
					(idx) => {
						ctx._blendPixel(
							idx,
							orig.r,
							orig.g,
							orig.b,
							orig.a * ctx._state.globalAlpha,
						);
					},
					false,
					null,
				);
			} else {
				ctx.fill(rule);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `${rule} clip=${clip}`);
	}

	// Zero alpha is a no-op.
	const base = new VirtualOffscreenCanvas(w, h);
	const bCtx = base.getContext('2d');
	bCtx.fillStyle = '#224466';
	bCtx.fillRect(0, 0, w, h);
	const beforeZero = bCtx.getImageData(0, 0, w, h).data;
	bCtx.globalAlpha = 0;
	bCtx.fillStyle = '#ff0000';
	bCtx.beginPath();
	bCtx.roundRect(10, 10, 100, 60, 12);
	bCtx.fill();
	assert.deepEqual(base.getPixelBuffer(), beforeZero);
});

test('fill() Porter-Duff _rasterizeFillSolidSpan u32 fast paths match _blendPixel for copy, destination-out, destination-in, and lighter', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 120;
	const h = 80;

	for (const op of [
		'copy',
		'destination-out',
		'destination-in',
		'lighter',
		'destination-over',
		'source-in',
		'source-out',
		'source-atop',
		'destination-atop',
		'xor',
		'multiply',
		'screen',
		'darken',
		'lighten',
		'overlay',
		'color-dodge',
		'color-burn',
		'hard-light',
		'soft-light',
		'difference',
		'exclusion',
		'hue',
		'saturation',
		'color',
		'luminosity',
	]) {
		for (const ga of [0, 0.5, 1]) {
			for (const clip of [false, true]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#183048';
					ctx.fillRect(40, 0, 40, h);
					ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
					ctx.fillRect(80, 0, 40, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(16, 12, 88, 56);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.fillStyle = '#28b4f0';
					ctx.globalAlpha = ga;
					ctx.beginPath();
					ctx.roundRect(10, 8, 100, 64, 14);
					ctx.rect(40, 26, 40, 28);
					if (useRef) {
						const orig = ctx._state.fillColor;
						ctx._rasterizeFillSubpaths(
							ctx._path.getSubpaths(),
							'evenodd',
							(idx) => {
								ctx._blendPixel(idx, orig.r, orig.g, orig.b, orig.a * ga);
							},
							false,
							null,
						);
					} else {
						ctx.fill('evenodd');
					}
					return c.getPixelBuffer();
				};
				assert.deepEqual(run(false), run(true), `${op} ga=${ga} clip=${clip}`);
			}
		}
	}
});
