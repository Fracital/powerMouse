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

test('_drawImageScaledSourceOverGa1 matches _blendPixel across opaque, zero, mixed alpha, and clip', async () => {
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
	const dx = 10;
	const dy = 8;
	const dw = 64;
	const dh = 48;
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
							sBuf[sOff + 3] / 255,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(
			run(false),
			run(true),
			`scaled source-over ga=1 clip=${clip}`,
		);
	}
});
