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

test('9-arg subrect 1:1 drawImage source-over u32 fast path matches _blendPixel across opaque, zero, and mixed alpha', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const sw = 96;
	const sh = 72;
	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	// Left: opaque, middle: translucent, right: zero alpha.
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 32, sh);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(32, 0, 32, sh);
	const sBuf = src.getPixelBuffer();

	const cw = 96;
	const ch = 72;
	for (const clip of [false, true]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#183048';
			ctx.fillRect(24, 0, 28, ch);
			ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
			ctx.fillRect(52, 0, 44, ch);
			if (clip) {
				ctx.beginPath();
				ctx.rect(12, 10, 68, 52);
				ctx.clip();
			}
			const sx = 8;
			const sy = 6;
			const cropW = 72;
			const cropH = 54;
			const dx = 10;
			const dy = 8;
			if (!useRef) {
				ctx.drawImage(src, sx, sy, cropW, cropH, dx, dy, cropW, cropH);
			} else {
				const clipMask = ctx._state.clipMask;
				for (let r = 0; r < cropH; r++) {
					for (let col = 0; col < cropW; col++) {
						const pIdx = (dy + r) * cw + (dx + col);
						if (clipMask && clipMask[pIdx] === 0) continue;
						const sOff = ((sy + r) * sw + (sx + col)) * 4;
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
		assert.deepEqual(run(false), run(true), `9-arg 1:1 clip=${clip}`);
	}
});
