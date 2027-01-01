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

test('fillRect copy composite u32 fast path matches _blendPixel for opaque, translucent, zero-alpha, and clipped rects', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 100;
	const h = 80;

	const cases = [
		{ name: 'opaque', color: '#ee5522', ga: 1, clip: false },
		{
			name: 'translucent',
			color: 'rgba(40, 160, 220, 0.5)',
			ga: 0.8,
			clip: false,
		},
		{ name: 'zeroAlpha', color: 'rgba(10, 20, 30, 0)', ga: 1, clip: false },
		{
			name: 'clippedTranslucent',
			color: 'rgba(120, 220, 80, 0.4)',
			ga: 1,
			clip: true,
		},
	];

	for (const tc of cases) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#112233';
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(18, 12, 60, 50);
				ctx.clip();
			}
			ctx.globalCompositeOperation = 'copy';
			ctx.globalAlpha = tc.ga;
			ctx.fillStyle = tc.color;
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.fillRect(10, 8, 76, 60);

		const ref = make();
		const fc = ref.ctx._state.fillColor;
		const sa = fc.a * tc.ga;
		const clipMask = ref.ctx._ensureClipMask();
		for (let py = 8; py < 68; py++) {
			for (let px = 10; px < 86; px++) {
				const pIdx = py * w + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
			}
		}

		assert.deepEqual(fast.c.getPixelBuffer(), ref.c.getPixelBuffer(), tc.name);
	}
});
