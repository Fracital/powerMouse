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

test('drawImage 1:1 Porter-Duff u32 fast paths match _blendPixel across empty, opaque, partial dst, and alpha', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 96;
	const ch = 72;
	const sw = 36;
	const sh = 24;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 12, 12);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(12, 0, 12, 24);
	// Low alpha edge case (sa=1/255) to catch RGB zeroing bugs when outA>0 and na===0.
	const sBufRaw = src.getPixelBuffer();
	for (let y = 12; y < 24; y++) {
		for (let x = 0; x < 12; x++) {
			const off = (y * sw + x) * 4;
			sBufRaw[off] = 200;
			sBufRaw[off + 1] = 100;
			sBufRaw[off + 2] = 50;
			sBufRaw[off + 3] = 1;
		}
	}
	// Rightmost strip remains transparent (sa === 0).

	for (const op of [
		'destination-in',
		'destination-over',
		'source-in',
		'source-out',
		'source-atop',
		'destination-atop',
		'xor',
	]) {
		for (const ga of [0.5, 1]) {
			const make = () => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				// Empty left, opaque middle, partial alpha right
				ctx.fillStyle = '#224466';
				ctx.fillRect(16, 0, 14, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
				ctx.fillRect(30, 0, 22, ch);
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = ga;
				return { c, ctx };
			};

			const fast = make();
			fast.ctx.drawImage(src, 8, 12);

			const ref = make();
			const sBuf = src.getPixelBuffer();
			for (let sy = 0; sy < sh; sy++) {
				for (let sx = 0; sx < sw; sx++) {
					const sOff = (sy * sw + sx) * 4;
					const dOff = ((12 + sy) * cw + (8 + sx)) * 4;
					ref.ctx._blendPixel(
						dOff,
						sBuf[sOff],
						sBuf[sOff + 1],
						sBuf[sOff + 2],
						(sBuf[sOff + 3] / 255) * ga,
					);
				}
			}

			assert.deepEqual(
				fast.c.getPixelBuffer(),
				ref.c.getPixelBuffer(),
				`${op} ga=${ga}`,
			);
		}
	}
});
