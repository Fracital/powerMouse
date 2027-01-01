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

test('_drawImageRotatedSourceOver incremental affine DDA matches inverse-mapped _blendPixel across opaque, zero, mixed alpha, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const sw = 32;
	const sh = 24;
	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 10, sh);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(10, 0, 10, sh);
	const sBuf = src.getPixelBuffer();

	const cw = 96;
	const ch = 72;
	for (const ga of [0.5, 1]) {
		for (const clip of [false, true]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#183048';
				ctx.fillRect(28, 0, 28, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
				ctx.fillRect(56, 0, 40, ch);
				if (clip) {
					ctx.beginPath();
					ctx.rect(14, 10, 68, 52);
					ctx.clip();
				}
				ctx.translate(48, 36);
				ctx.rotate(0.35);
				ctx.globalAlpha = ga;
				if (!useRef) {
					ctx.drawImage(src, -24, -18, 48, 36);
				} else {
					const clipMask = ctx._ensureClipMask();
					const inv = ctx._ctmMatrix().inverse();
					for (let py = 0; py < ch; py++) {
						for (let px = 0; px < cw; px++) {
							const pIdx = py * cw + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const tx = px + 0.5;
							const ty = py + 0.5;
							const u = (inv.a * tx + inv.c * ty + inv.e + 24) / 48;
							const v = (inv.b * tx + inv.d * ty + inv.f + 18) / 36;
							if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
							const ix = Math.floor(u * sw);
							const iy = Math.floor(v * sh);
							const sOff = (iy * sw + ix) * 4;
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
				`rotated source-over ga=${ga} clip=${clip}`,
			);
		}
	}
});
