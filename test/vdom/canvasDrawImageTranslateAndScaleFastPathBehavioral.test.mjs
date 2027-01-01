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

test('drawImage scaled u32 fast path honors axis-aligned scale+translate (DPR=2, flip, alpha, and clip)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 128;
	const ch = 100;
	const sw = 24;
	const sh = 20;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 12, 10);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(12, 0, 12, 20);
	sCtx.fillStyle = 'rgba(90, 220, 100, 0.7)';
	sCtx.fillRect(0, 10, 12, 10);

	const cases = [
		{
			name: 'dpr2_opaque',
			sx: 2,
			sy: 2,
			tx: 6,
			ty: 8,
			dx: 4,
			dy: 3,
			ga: 1,
			clip: false,
		},
		{
			name: 'dpr2_alpha05_clip',
			sx: 2,
			sy: 2,
			tx: 4,
			ty: 4,
			dx: 5,
			dy: 4,
			ga: 0.5,
			clip: true,
		},
		{
			name: 'neg_flip',
			sx: -2,
			sy: 1.5,
			tx: 96,
			ty: 10,
			dx: 4,
			dy: 4,
			ga: 0.8,
			clip: false,
		},
	];

	for (const tc of cases) {
		const fast = new VirtualOffscreenCanvas(cw, ch);
		const fCtx = fast.getContext('2d');
		fCtx.fillStyle = '#182838';
		fCtx.fillRect(0, 0, 64, ch);
		fCtx.fillStyle = 'rgba(200, 100, 50, 0.4)';
		fCtx.fillRect(64, 0, 64, ch);
		if (tc.clip) {
			fCtx.beginPath();
			fCtx.rect(20, 16, 70, 60);
			fCtx.clip();
		}
		fCtx.translate(tc.tx, tc.ty);
		fCtx.scale(tc.sx, tc.sy);
		fCtx.globalAlpha = tc.ga;
		fCtx.drawImage(src, tc.dx, tc.dy);

		const ref = new VirtualOffscreenCanvas(cw, ch);
		const rCtx = ref.getContext('2d');
		rCtx.fillStyle = '#182838';
		rCtx.fillRect(0, 0, 64, ch);
		rCtx.fillStyle = 'rgba(200, 100, 50, 0.4)';
		rCtx.fillRect(64, 0, 64, ch);
		if (tc.clip) {
			rCtx.beginPath();
			rCtx.rect(20, 16, 70, 60);
			rCtx.clip();
		}
		rCtx.globalAlpha = tc.ga;
		// Compute direct inverse-mapped reference with identity matrix (tdx, tdy, tdw, tdh).
		rCtx.drawImage(
			src,
			0,
			0,
			sw,
			sh,
			tc.dx * tc.sx + tc.tx,
			tc.dy * tc.sy + tc.ty,
			sw * tc.sx,
			sh * tc.sy,
		);

		assert.deepEqual(fast.getPixelBuffer(), ref.getPixelBuffer(), tc.name);
	}
});
