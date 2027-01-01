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

function makePattern(VirtualOffscreenCanvas, translucent) {
	const pat = new VirtualOffscreenCanvas(12, 8);
	const pCtx = pat.getContext('2d');
	const buf = pat.getPixelBuffer();
	for (let y = 0; y < 8; y++) {
		for (let x = 0; x < 12; x++) {
			const off = (y * 12 + x) * 4;
			buf[off] = (x * 21) & 255;
			buf[off + 1] = (y * 31) & 255;
			buf[off + 2] = ((x + y) * 13) & 255;
			buf[off + 3] = translucent && (x + y) % 5 === 0 ? 128 : 255;
		}
	}
	void pCtx;
	return pat;
}

test('_fillRectPatRepeatOpaque matches per-pixel pattern tiling across offsets, sizes, translucency, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;
	const cases = [
		{ x: 0, y: 0, rw: w, rh: h, translucent: false, clip: false },
		{ x: 7, y: 5, rw: 73, rh: 51, translucent: false, clip: false },
		{ x: 13, y: 19, rw: 5, rh: 4, translucent: false, clip: false },
		{ x: 5, y: 3, rw: 80, rh: 60, translucent: true, clip: false },
		{ x: 0, y: 0, rw: w, rh: h, translucent: false, clip: true },
	];

	for (const tc of cases) {
		const patSrc = makePattern(VirtualOffscreenCanvas, tc.translucent);
		const sBuf = patSrc.getPixelBuffer();
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#204060';
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(10, 8, 60, 44);
				ctx.clip();
			}
			ctx.fillStyle = ctx.createPattern(patSrc, 'repeat');
			if (!useRef) {
				ctx.fillRect(tc.x, tc.y, tc.rw, tc.rh);
			} else {
				const clipMask = ctx._ensureClipMask();
				for (let py = tc.y; py < tc.y + tc.rh; py++) {
					const sy = py % 8;
					for (let px = tc.x; px < tc.x + tc.rw; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const sx = px % 12;
						const sOff = (sy * 12 + sx) * 4;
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
			`fillRect pat repeat ${JSON.stringify(tc)}`,
		);
	}
});
