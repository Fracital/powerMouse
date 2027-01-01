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
	return pat;
}

test('_rasterizeFillSubpaths opaque repeat pattern doubling matches _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;
	const cases = [
		{ rep: 'repeat', translucent: false, clip: false },
		{ rep: 'repeat-x', translucent: false, clip: false },
		{ rep: 'repeat', translucent: true, clip: false },
		{ rep: 'repeat', translucent: false, clip: true },
		{ rep: 'no-repeat', translucent: false, clip: false },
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
				ctx.rect(18, 12, 60, 48);
				ctx.clip();
			}
			ctx.fillStyle = ctx.createPattern(patSrc, tc.rep);
			ctx.beginPath();
			ctx.arc(48, 36, 30, 0, Math.PI * 2);
			ctx.closePath();
			if (!useRef) {
				ctx.fill();
			} else {
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					'nonzero',
					(idx, px, py) => {
						if ((tc.rep === 'repeat-x' || tc.rep === 'no-repeat') && py >= 8) {
							return;
						}
						if ((tc.rep === 'repeat-y' || tc.rep === 'no-repeat') && px >= 12) {
							return;
						}
						const sOff = ((py % 8) * 12 + (px % 12)) * 4;
						ctx._blendPixel(
							idx,
							sBuf[sOff],
							sBuf[sOff + 1],
							sBuf[sOff + 2],
							sBuf[sOff + 3] / 255,
						);
					},
					false,
					ctx._state.transform,
				);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `fill pat ${JSON.stringify(tc)}`);
	}
});
