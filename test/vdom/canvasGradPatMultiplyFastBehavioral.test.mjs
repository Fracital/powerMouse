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

function seedDst(ctx, w, h) {
	ctx.fillStyle = '#183048';
	ctx.fillRect(0, 0, w >>> 1, h);
	ctx.fillStyle = 'rgba(200, 110, 60, 0.55)';
	ctx.fillRect(w >>> 1, 0, w - (w >>> 1) - 6, h);
}

test('_fillRectGrad2StopMultiply matches _blendPixel across linear, radial, conic, ga, opaque/mixed stops, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 40;
	const h = 32;
	for (const kind of ['linear', 'radial', 'conic']) {
		for (const opaque of [true, false]) {
			for (const ga of [0.7, 1]) {
				for (const clip of [false, true]) {
					const run = (useRef) => {
						const c = new VirtualOffscreenCanvas(w, h);
						const ctx = c.getContext('2d');
						seedDst(ctx, w, h);
						if (clip) {
							ctx.beginPath();
							ctx.rect(6, 5, 28, 22);
							ctx.clip();
						}
						const grad =
							kind === 'linear'
								? ctx.createLinearGradient(4, 4, 34, 28)
								: kind === 'radial'
									? ctx.createRadialGradient(20, 16, 2, 20, 16, 18)
									: ctx.createConicGradient(0.4, 20, 16);
						if (opaque) {
							grad.addColorStop(0, '#dc5028');
							grad.addColorStop(1, '#3c64f0');
						} else {
							grad.addColorStop(0, 'rgba(220, 80, 40, 0.85)');
							grad.addColorStop(1, 'rgba(60, 100, 240, 0)');
						}
						ctx.fillStyle = grad;
						ctx.globalCompositeOperation = 'multiply';
						ctx.globalAlpha = ga;
						if (!useRef) {
							ctx.fillRect(4, 4, 32, 24);
						} else {
							const clipMask = ctx._ensureClipMask();
							for (let py = 4; py < 28; py++) {
								for (let px = 4; px < 36; px++) {
									const pIdx = py * w + px;
									if (clipMask && clipMask[pIdx] === 0) continue;
									const col = grad.sample(px + 0.5, py + 0.5);
									ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
								}
							}
						}
						return c.getPixelBuffer();
					};
					assert.deepEqual(
						run(false),
						run(true),
						`2-stop multiply ${kind} opaque=${opaque} ga=${ga} clip=${clip}`,
					);
				}
			}
		}
	}
});

test('_fillRectPatternMultiply matches _blendPixel across repeat modes, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const patSrc = new VirtualOffscreenCanvas(8, 6);
	const pCtx = patSrc.getContext('2d');
	pCtx.fillStyle = '#e04030';
	pCtx.fillRect(0, 0, 4, 3);
	pCtx.fillStyle = 'rgba(30, 180, 220, 0.5)';
	pCtx.fillRect(4, 0, 4, 3);
	pCtx.fillStyle = 'rgba(90, 220, 80, 0.75)';
	pCtx.fillRect(0, 3, 4, 3);
	const sBuf = patSrc.getPixelBuffer();
	const w = 36;
	const h = 28;
	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const ga of [0.8, 1]) {
			for (const clip of [false, true]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					seedDst(ctx, w, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(5, 4, 24, 20);
						ctx.clip();
					}
					ctx.fillStyle = ctx.createPattern(patSrc, rep);
					ctx.globalCompositeOperation = 'multiply';
					ctx.globalAlpha = ga;
					if (!useRef) {
						ctx.fillRect(0, 0, w, h);
					} else {
						const clipMask = ctx._ensureClipMask();
						for (let py = 0; py < h; py++) {
							if ((rep === 'repeat-x' || rep === 'no-repeat') && py >= 6) {
								continue;
							}
							const sy = py % 6;
							for (let px = 0; px < w; px++) {
								if ((rep === 'repeat-y' || rep === 'no-repeat') && px >= 8) {
									continue;
								}
								const pIdx = py * w + px;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const sx = px % 8;
								const sOff = (sy * 8 + sx) * 4;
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
					return c.getPixelBuffer();
				};
				assert.deepEqual(
					run(false),
					run(true),
					`pattern multiply ${rep} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
