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

const OPS = [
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

function makeSrc(VirtualOffscreenCanvas) {
	const src = new VirtualOffscreenCanvas(24, 18);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#000000';
	sCtx.fillRect(0, 0, 6, 9);
	sCtx.fillStyle = '#ffffff';
	sCtx.fillRect(6, 0, 6, 9);
	sCtx.fillStyle = '#d04828';
	sCtx.fillRect(12, 0, 6, 9);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.55)';
	sCtx.fillRect(0, 9, 12, 9);
	sCtx.fillStyle = 'rgba(180, 60, 220, 0.9)';
	sCtx.fillRect(12, 9, 12, 9);
	return src;
}

test('_drawImageScaledSepBlend matches _blendPixel across all 11 separable blend modes, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const src = makeSrc(VirtualOffscreenCanvas);
	const sBuf = src.getPixelBuffer();
	const sw = src.width;
	const sh = src.height;
	const cw = 64;
	const ch = 48;
	const dx = 8;
	const dy = 6;
	const dw = 48;
	const dh = 36;
	for (const op of OPS) {
		for (const ga of [0.65, 1]) {
			for (const clip of [false, true]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(cw, ch);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#000000';
					ctx.fillRect(0, 0, 20, ch);
					ctx.fillStyle = '#2070a0';
					ctx.fillRect(20, 0, 22, ch);
					ctx.fillStyle = 'rgba(220, 130, 60, 0.5)';
					ctx.fillRect(42, 0, 18, ch);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 40, 28);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					if (!useRef) {
						ctx.drawImage(src, dx, dy, dw, dh);
					} else {
						const clipMask = ctx._ensureClipMask();
						for (let py = dy; py < dy + dh; py++) {
							const v = (py + 0.5 - dy) / dh;
							const iy = Math.floor(v * sh);
							for (let px = dx; px < dx + dw; px++) {
								const pIdx = py * cw + px;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const u = (px + 0.5 - dx) / dw;
								const ix = Math.floor(u * sw);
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
					`scaled sep ${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});

test('_drawImageRotatedSepBlend matches inverse-mapped _blendPixel across all 11 separable blend modes, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const src = makeSrc(VirtualOffscreenCanvas);
	const sBuf = src.getPixelBuffer();
	const sw = src.width;
	const sh = src.height;
	const cw = 64;
	const ch = 48;
	for (const op of OPS) {
		for (const ga of [0.65, 1]) {
			for (const clip of [false, true]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(cw, ch);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#000000';
					ctx.fillRect(0, 0, 20, ch);
					ctx.fillStyle = '#2070a0';
					ctx.fillRect(20, 0, 22, ch);
					ctx.fillStyle = 'rgba(220, 130, 60, 0.5)';
					ctx.fillRect(42, 0, 18, ch);
					if (clip) {
						ctx.beginPath();
						ctx.rect(10, 8, 44, 32);
						ctx.clip();
					}
					ctx.translate(32, 24);
					ctx.rotate(0.35);
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					if (!useRef) {
						ctx.drawImage(src, -18, -14, 36, 28);
					} else {
						const clipMask = ctx._ensureClipMask();
						const inv = ctx._ctmMatrix().inverse();
						for (let py = 0; py < ch; py++) {
							for (let px = 0; px < cw; px++) {
								const pIdx = py * cw + px;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const tx = px + 0.5;
								const ty = py + 0.5;
								const u = (inv.a * tx + inv.c * ty + inv.e + 18) / 36;
								const v = (inv.b * tx + inv.d * ty + inv.f + 14) / 28;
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
					`rotated sep ${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
