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

test('_drawImage1to1SepBlend matches _blendPixel across all 11 separable blend modes and globalAlpha', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 32;
	const h = 24;
	const src = new VirtualOffscreenCanvas(w, h);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#000000';
	sCtx.fillRect(0, 0, 8, 8);
	sCtx.fillStyle = '#ffffff';
	sCtx.fillRect(8, 0, 8, 8);
	sCtx.fillStyle = '#d04828';
	sCtx.fillRect(16, 0, 8, 8);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.55)';
	sCtx.fillRect(0, 8, 16, 8);
	sCtx.fillStyle = 'rgba(180, 60, 220, 0.9)';
	sCtx.fillRect(16, 8, 16, 8);
	const sBuf = src.getPixelBuffer();

	const ops = [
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
	];

	for (const op of ops) {
		for (const ga of [0.65, 1]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#000000';
				ctx.fillRect(0, 0, 10, h);
				ctx.fillStyle = '#2070a0';
				ctx.fillRect(10, 0, 10, h);
				ctx.fillStyle = 'rgba(220, 130, 60, 0.5)';
				ctx.fillRect(20, 0, 8, h);
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = ga;
				if (!useRef) {
					ctx.drawImage(src, 0, 0);
				} else {
					for (let py = 0; py < h; py++) {
						for (let px = 0; px < w; px++) {
							const off = (py * w + px) * 4;
							ctx._blendPixel(
								off,
								sBuf[off],
								sBuf[off + 1],
								sBuf[off + 2],
								(sBuf[off + 3] / 255) * ga,
							);
						}
					}
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `1to1 sep ${op} ga=${ga}`);
		}
	}
});
