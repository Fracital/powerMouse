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

test('drawImage 1:1 copy composite row-memcpy fast path matches pixel copy and leaves clipped copy untouched outside clip', async () => {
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
	sCtx.fillRect(16, 0, 16, 12);
	// Bottom-left remains transparent (0,0,0,0), which copy must overwrite.

	for (const { tx, ty, clip } of [
		{ tx: 0, ty: 0, clip: false },
		{ tx: 10, ty: 8, clip: false },
		{ tx: -8, ty: -6, clip: false },
		{ tx: 12, ty: 10, clip: true },
	]) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#182838';
			ctx.fillRect(0, 0, cw, ch);
			if (clip) {
				ctx.beginPath();
				ctx.rect(18, 16, 20, 18);
				ctx.clip();
			}
			ctx.translate(tx, ty);
			ctx.globalCompositeOperation = 'copy';
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.drawImage(src, 4, 6);

		const ref = make();
		const sBuf = src.getPixelBuffer();
		const rBuf = ref.c.getPixelBuffer();
		const clipMask = ref.ctx._ensureClipMask();
		for (let sy = 0; sy < sh; sy++) {
			const dy = 6 + ty + sy;
			if (dy < 0 || dy >= ch) continue;
			for (let sx = 0; sx < sw; sx++) {
				const dx = 4 + tx + sx;
				if (dx < 0 || dx >= cw) continue;
				const pIdx = dy * cw + dx;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const sOff = (sy * sw + sx) * 4;
				const dOff = pIdx * 4;
				rBuf[dOff] = sBuf[sOff];
				rBuf[dOff + 1] = sBuf[sOff + 1];
				rBuf[dOff + 2] = sBuf[sOff + 2];
				rBuf[dOff + 3] = sBuf[sOff + 3];
			}
		}

		assert.deepEqual(
			fast.c.getPixelBuffer(),
			ref.c.getPixelBuffer(),
			`tx=${tx} ty=${ty} clip=${clip}`,
		);
	}
});

test('drawImage 1:1 destination-out and lighter u32 fast paths match _blendPixel across empty, opaque, partial dst, and alpha', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 96;
	const ch = 72;
	const sw = 32;
	const sh = 24;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 12, 12);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(12, 0, 12, 24);
	// Rightmost strip remains transparent (sa === 0).

	for (const op of ['destination-out', 'lighter']) {
		for (const ga of [0.5, 1]) {
			const make = () => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				// Empty left, opaque middle, partial alpha right
				ctx.fillStyle = '#224466';
				ctx.fillRect(16, 0, 12, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
				ctx.fillRect(28, 0, 20, ch);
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

test('destination-out preserves RGB when keep > 0 and da > 0 even if clampByte(da * keep) === 0', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 16;
	const h = 16;
	const src = new VirtualOffscreenCanvas(w, h);
	const sCtx = src.getContext('2d');
	// sa = 254/255 so keep = 1/255 > 0.
	const sBuf = sCtx.canvas.getPixelBuffer();
	for (let i = 0; i < w * h * 4; i += 4) {
		sBuf[i] = 10;
		sBuf[i + 1] = 20;
		sBuf[i + 2] = 30;
		sBuf[i + 3] = 254;
	}

	const makeDst = () => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		const dBuf = c.getPixelBuffer();
		for (let i = 0; i < w * h * 4; i += 4) {
			dBuf[i] = 185;
			dBuf[i + 1] = 90;
			dBuf[i + 2] = 45;
			dBuf[i + 3] = 100;
		}
		ctx.globalCompositeOperation = 'destination-out';
		return { c, ctx };
	};

	const fast = makeDst();
	fast.ctx.drawImage(src, 0, 0);

	const ref = makeDst();
	for (let i = 0; i < w * h * 4; i += 4) {
		ref.ctx._blendPixel(i, 10, 20, 30, 254 / 255);
	}
	assert.deepEqual(fast.c.getPixelBuffer(), ref.c.getPixelBuffer());
	assert.equal(fast.c.getPixelBuffer()[0], 185);
	assert.equal(fast.c.getPixelBuffer()[3], 0);
});

test('rotated translucent drawImage u32 fast path matches inverse-mapped _blendPixel across empty, opaque, partial dst, and clip', async () => {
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

	for (const clip of [false, true]) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#224466';
			ctx.fillRect(32, 0, 32, ch);
			ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
			ctx.fillRect(64, 0, 32, ch);
			if (clip) {
				ctx.beginPath();
				ctx.rect(18, 12, 60, 52);
				ctx.clip();
			}
			ctx.translate(48, 40);
			ctx.rotate(0.45);
			ctx.globalAlpha = 0.5;
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.drawImage(src, -16, -12);

		const ref = make();
		const inv = ref.ctx._ctmMatrix().inverse();
		const sBuf = src.getPixelBuffer();
		const clipMask = ref.ctx._ensureClipMask();
		for (let py = 0; py < ch; py++) {
			for (let px = 0; px < cw; px++) {
				const pIdx = py * cw + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const tx = px + 0.5;
				const ty = py + 0.5;
				const u = (inv.a * tx + inv.c * ty + inv.e + 16) / sw;
				const v = (inv.b * tx + inv.d * ty + inv.f + 12) / sh;
				if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
				const ix = Math.floor(u * sw);
				const iy = Math.floor(v * sh);
				if (ix < 0 || ix >= sw || iy < 0 || iy >= sh) continue;
				const sOff = (iy * sw + ix) * 4;
				ref.ctx._blendPixel(
					pIdx * 4,
					sBuf[sOff],
					sBuf[sOff + 1],
					sBuf[sOff + 2],
					(sBuf[sOff + 3] / 255) * 0.5,
				);
			}
		}

		assert.deepEqual(
			fast.c.getPixelBuffer(),
			ref.c.getPixelBuffer(),
			`rot_a05 clip=${clip}`,
		);
	}
});
