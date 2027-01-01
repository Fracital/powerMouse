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

const ALL_BLEND_OPS = [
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
];

test('blendPackedOpU32 inline separable and HSL modes match _blendPixel across fillRect gradients and patterns', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 36;
	const h = 28;
	const patSrc = new VirtualOffscreenCanvas(8, 6);
	const pCtx = patSrc.getContext('2d');
	pCtx.fillStyle = '#000000';
	pCtx.fillRect(0, 0, 2, 3);
	pCtx.fillStyle = '#ffffff';
	pCtx.fillRect(2, 0, 2, 3);
	pCtx.fillStyle = '#dc4828';
	pCtx.fillRect(4, 0, 4, 3);
	pCtx.fillStyle = 'rgba(40, 180, 220, 0.6)';
	pCtx.fillRect(0, 3, 4, 3);
	pCtx.fillStyle = 'rgba(180, 60, 220, 0.85)';
	pCtx.fillRect(4, 3, 4, 3);
	const sBuf = patSrc.getPixelBuffer();

	for (const op of ALL_BLEND_OPS) {
		for (const kind of ['gradient', 'pattern']) {
			const ga = kind === 'gradient' ? 0.75 : 1;
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#000000';
				ctx.fillRect(0, 0, 10, h);
				ctx.fillStyle = '#2070a0';
				ctx.fillRect(10, 0, 12, h);
				ctx.fillStyle = 'rgba(220, 130, 60, 0.55)';
				ctx.fillRect(22, 0, 10, h);
				const grad = ctx.createLinearGradient(4, 4, 34, 28);
				grad.addColorStop(0, 'rgba(220, 80, 40, 1)');
				grad.addColorStop(0.5, 'rgba(60, 210, 120, 0.7)');
				grad.addColorStop(1, 'rgba(60, 100, 240, 0.9)');
				ctx.fillStyle =
					kind === 'gradient' ? grad : ctx.createPattern(patSrc, 'repeat');
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = ga;
				if (!useRef) {
					ctx.fillRect(0, 0, w, h);
				} else {
					for (let py = 0; py < h; py++) {
						for (let px = 0; px < w; px++) {
							const pIdx = py * w + px;
							if (kind === 'gradient') {
								const col = grad.sample(px + 0.5, py + 0.5);
								ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
							} else {
								const sOff = ((py % 6) * 8 + (px % 8)) * 4;
								ctx._blendPixel(
									pIdx * 4,
									sBuf[sOff],
									sBuf[sOff + 1],
									sBuf[sOff + 2],
									(sBuf[sOff + 3] / 255) * ga,
								);
							}
						}
					}
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(
				run(false),
				run(true),
				`blendPackedOpU32 ${op} ${kind} ga=${ga}`,
			);
		}
	}
});
