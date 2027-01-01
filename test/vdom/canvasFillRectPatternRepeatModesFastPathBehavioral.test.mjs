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

test('fillRect pattern u32 fast path matches sample() across repeat, repeat-x, repeat-y, and no-repeat (with and without clip)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 80;
	const ch = 64;
	const sw = 12;
	const sh = 10;

	const tile = new VirtualOffscreenCanvas(sw, sh);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ee5522';
	tCtx.fillRect(0, 0, 6, 5);
	tCtx.fillStyle = 'rgba(40, 160, 220, 0.5)';
	tCtx.fillRect(6, 0, 6, 10);
	tCtx.fillStyle = 'rgba(120, 220, 80, 0.7)';
	tCtx.fillRect(0, 5, 6, 5);

	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const clip of [false, true]) {
			const make = () => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				// Partial background covering all 3 alpha states (0, 255, partial)
				ctx.fillStyle = '#1a2b3c';
				ctx.fillRect(0, 0, 30, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.4)';
				ctx.fillRect(30, 0, 25, ch);
				if (clip) {
					ctx.beginPath();
					ctx.rect(5, 3, 45, 35);
					ctx.clip();
				}
				const pat = ctx.createPattern(tile, rep);
				ctx.fillStyle = pat;
				return { c, ctx, pat };
			};

			const fast = make();
			fast.ctx.fillRect(0, 0, cw, ch);

			const ref = make();
			const origSample = ref.pat.sample.bind(ref.pat);
			const origAlpha = ref.ctx._state.globalAlpha;
			// Compare against direct pat.sample() + _blendPixel across the rect.
			const clipMask = ref.ctx._ensureClipMask();
			for (let py = 0; py < ch; py++) {
				for (let px = 0; px < cw; px++) {
					const pIdx = py * cw + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const col = origSample(px, py);
					ref.ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * origAlpha);
				}
			}

			assert.deepEqual(
				fast.c.getPixelBuffer(),
				ref.c.getPixelBuffer(),
				`${rep} clip=${clip}`,
			);
		}
	}

	// Rect entirely past no-repeat tile bounds is a no-op.
	const c = new VirtualOffscreenCanvas(cw, ch);
	const ctx = c.getContext('2d');
	ctx.fillStyle = '#102030';
	ctx.fillRect(0, 0, cw, ch);
	const before = ctx.getImageData(0, 0, cw, ch).data;
	ctx.fillStyle = ctx.createPattern(tile, 'no-repeat');
	ctx.fillRect(20, 20, 40, 30);
	assert.deepEqual(c.getPixelBuffer(), before);
});

test('fillRect translucent pattern u32 fast path matches sample() across all 4 repetition modes and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 80;
	const ch = 64;
	const sw = 12;
	const sh = 10;

	const tile = new VirtualOffscreenCanvas(sw, sh);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ee5522';
	tCtx.fillRect(0, 0, 6, 5);
	tCtx.fillStyle = 'rgba(40, 160, 220, 0.5)';
	tCtx.fillRect(6, 0, 6, 10);
	tCtx.fillStyle = 'rgba(120, 220, 80, 0.7)';
	tCtx.fillRect(0, 5, 6, 5);

	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const clip of [false, true]) {
			const make = () => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#1a2b3c';
				ctx.fillRect(0, 0, 30, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.4)';
				ctx.fillRect(30, 0, 25, ch);
				if (clip) {
					ctx.beginPath();
					ctx.rect(5, 3, 45, 35);
					ctx.clip();
				}
				const pat = ctx.createPattern(tile, rep);
				ctx.fillStyle = pat;
				ctx.globalAlpha = 0.5;
				return { c, ctx, pat };
			};

			const fast = make();
			fast.ctx.fillRect(0, 0, cw, ch);

			const ref = make();
			const clipMask = ref.ctx._ensureClipMask();
			for (let py = 0; py < ch; py++) {
				for (let px = 0; px < cw; px++) {
					const pIdx = py * cw + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const col = ref.pat.sample(px, py);
					ref.ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * 0.5);
				}
			}

			assert.deepEqual(
				fast.c.getPixelBuffer(),
				ref.c.getPixelBuffer(),
				`alpha05 ${rep} clip=${clip}`,
			);
		}
	}
});
