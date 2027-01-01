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

test('drawImage 1:1 u32 fast path honors integer translate (positive, negative, alpha, and clip)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 96;
	const ch = 80;
	const sw = 32;
	const sh = 24;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 16, 12);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(16, 0, 16, 24);
	sCtx.fillStyle = 'rgba(90, 220, 100, 0.7)';
	sCtx.fillRect(0, 12, 16, 12);

	const cases = [
		{ name: 'pos_opaque', tx: 14, ty: 10, dx: 4, dy: 6, ga: 1, clip: false },
		{
			name: 'neg_partial_clip',
			tx: -10,
			ty: -8,
			dx: 2,
			dy: 3,
			ga: 1,
			clip: false,
		},
		{
			name: 'alpha05_clipped',
			tx: 20,
			ty: 16,
			dx: 5,
			dy: 4,
			ga: 0.5,
			clip: true,
		},
	];

	for (const tc of cases) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#182838';
			ctx.fillRect(0, 0, 48, ch);
			ctx.fillStyle = 'rgba(200, 100, 50, 0.4)';
			ctx.fillRect(48, 0, 48, ch);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(18, 12, 50, 46);
				ctx.clip();
			}
			ctx.translate(tc.tx, tc.ty);
			ctx.globalAlpha = tc.ga;
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.drawImage(src, tc.dx, tc.dy);

		// Reference: non-integer +tiny epsilon? No, draw directly at translated coordinates with identity matrix.
		const ref = new VirtualOffscreenCanvas(cw, ch);
		const rCtx = ref.getContext('2d');
		rCtx.fillStyle = '#182838';
		rCtx.fillRect(0, 0, 48, ch);
		rCtx.fillStyle = 'rgba(200, 100, 50, 0.4)';
		rCtx.fillRect(48, 0, 48, ch);
		if (tc.clip) {
			rCtx.beginPath();
			rCtx.rect(18, 12, 50, 46);
			rCtx.clip();
		}
		rCtx.globalAlpha = tc.ga;
		rCtx.drawImage(src, tc.dx + tc.tx, tc.dy + tc.ty);

		assert.deepEqual(fast.c.getPixelBuffer(), ref.getPixelBuffer(), tc.name);
	}
});
