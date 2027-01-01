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
		'copy',
		'destination-in',
		'destination-over',
		'source-in',
		'source-out',
		'source-atop',
		'destination-atop',
		'xor',
		'multiply',
		'screen',
		'darken',
		'lighten',
		'overlay',
		'color-dodge',
		'color-burn',
		'hard-light',
		'soft-light',
		'difference',
		'exclusion',
		'hue',
		'saturation',
		'color',
		'luminosity',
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

test('drawImage scaled ixLut copy, destination-out, and destination-in u32 fast paths match inverse-mapped _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 96;
	const ch = 72;
	const sw = 24;
	const sh = 18;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 8, 9);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(8, 0, 8, 18);
	// Low alpha edge case (sa=1/255) to catch RGB zeroing bugs when outA>0 and na===0.
	const sBufRaw = src.getPixelBuffer();
	for (let y = 9; y < 18; y++) {
		for (let x = 0; x < 8; x++) {
			const off = (y * sw + x) * 4;
			sBufRaw[off] = 200;
			sBufRaw[off + 1] = 100;
			sBufRaw[off + 2] = 50;
			sBufRaw[off + 3] = 1;
		}
	}

	const cases = [
		{ op: 'copy', ga: 1, clip: false },
		{ op: 'copy', ga: 0.5, clip: false },
		{ op: 'copy', ga: 1, clip: true },
		{ op: 'destination-out', ga: 1, clip: false },
		{ op: 'destination-out', ga: 0.5, clip: true },
		{ op: 'destination-in', ga: 1, clip: false },
		{ op: 'destination-in', ga: 0.5, clip: true },
		{ op: 'lighter', ga: 1, clip: false },
		{ op: 'lighter', ga: 0.5, clip: true },
		{ op: 'destination-over', ga: 1, clip: false },
		{ op: 'destination-over', ga: 0.5, clip: true },
		{ op: 'source-in', ga: 1, clip: false },
		{ op: 'source-in', ga: 0.5, clip: true },
		{ op: 'source-out', ga: 1, clip: false },
		{ op: 'source-out', ga: 0.5, clip: true },
		{ op: 'source-atop', ga: 1, clip: false },
		{ op: 'source-atop', ga: 0.5, clip: true },
		{ op: 'destination-atop', ga: 1, clip: false },
		{ op: 'destination-atop', ga: 0.5, clip: true },
		{ op: 'xor', ga: 1, clip: false },
		{ op: 'xor', ga: 0.5, clip: true },
		{ op: 'multiply', ga: 1, clip: false },
		{ op: 'multiply', ga: 0.5, clip: true },
		{ op: 'screen', ga: 1, clip: false },
		{ op: 'screen', ga: 0.5, clip: true },
		{ op: 'darken', ga: 1, clip: false },
		{ op: 'darken', ga: 0.5, clip: true },
		{ op: 'lighten', ga: 1, clip: false },
		{ op: 'lighten', ga: 0.5, clip: true },
		{ op: 'overlay', ga: 1, clip: false },
		{ op: 'overlay', ga: 0.5, clip: true },
		{ op: 'color-dodge', ga: 1, clip: false },
		{ op: 'color-dodge', ga: 0.5, clip: true },
		{ op: 'color-burn', ga: 1, clip: false },
		{ op: 'color-burn', ga: 0.5, clip: true },
		{ op: 'hard-light', ga: 1, clip: false },
		{ op: 'hard-light', ga: 0.5, clip: true },
		{ op: 'soft-light', ga: 1, clip: false },
		{ op: 'soft-light', ga: 0.5, clip: true },
		{ op: 'difference', ga: 1, clip: false },
		{ op: 'difference', ga: 0.5, clip: true },
		{ op: 'exclusion', ga: 1, clip: false },
		{ op: 'exclusion', ga: 0.5, clip: true },
		{ op: 'hue', ga: 1, clip: false },
		{ op: 'hue', ga: 0.5, clip: true },
		{ op: 'saturation', ga: 1, clip: false },
		{ op: 'saturation', ga: 0.5, clip: true },
		{ op: 'color', ga: 1, clip: false },
		{ op: 'color', ga: 0.5, clip: true },
		{ op: 'luminosity', ga: 1, clip: false },
		{ op: 'luminosity', ga: 0.5, clip: true },
	];

	for (const tc of cases) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#224466';
			ctx.fillRect(28, 0, 28, ch);
			ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
			ctx.fillRect(56, 0, 40, ch);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(14, 10, 62, 48);
				ctx.clip();
			}
			ctx.globalCompositeOperation = tc.op;
			ctx.globalAlpha = tc.ga;
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.drawImage(src, 8, 6, 72, 54);

		const ref = make();
		const sBuf = src.getPixelBuffer();
		const clipMask = ref.ctx._ensureClipMask();
		for (let py = 6; py < 60; py++) {
			for (let px = 8; px < 80; px++) {
				const pIdx = py * cw + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const u = (px + 0.5 - 8) / 72;
				const v = (py + 0.5 - 6) / 54;
				const ix = Math.floor(u * sw);
				const iy = Math.floor(v * sh);
				const sOff = (iy * sw + ix) * 4;
				ref.ctx._blendPixel(
					pIdx * 4,
					sBuf[sOff],
					sBuf[sOff + 1],
					sBuf[sOff + 2],
					(sBuf[sOff + 3] / 255) * tc.ga,
				);
			}
		}

		assert.deepEqual(
			fast.c.getPixelBuffer(),
			ref.c.getPixelBuffer(),
			`scaled ${tc.op} ga=${tc.ga} clip=${tc.clip}`,
		);
	}
});

test('drawImage rotated copy, destination-out, and lighter u32 fast paths match inverse-mapped _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 96;
	const ch = 72;
	const sw = 24;
	const sh = 18;

	const src = new VirtualOffscreenCanvas(sw, sh);
	const sCtx = src.getContext('2d');
	sCtx.fillStyle = '#e05030';
	sCtx.fillRect(0, 0, 8, 9);
	sCtx.fillStyle = 'rgba(40, 180, 230, 0.5)';
	sCtx.fillRect(8, 0, 8, 18);
	const sBufRaw = src.getPixelBuffer();
	for (let y = 9; y < 18; y++) {
		for (let x = 0; x < 8; x++) {
			const off = (y * sw + x) * 4;
			sBufRaw[off] = 200;
			sBufRaw[off + 1] = 100;
			sBufRaw[off + 2] = 50;
			sBufRaw[off + 3] = 1;
		}
	}

	const cases = [
		{ op: 'copy', ga: 1, clip: false },
		{ op: 'copy', ga: 0.5, clip: false },
		{ op: 'copy', ga: 1, clip: true },
		{ op: 'destination-out', ga: 1, clip: false },
		{ op: 'destination-out', ga: 0.5, clip: true },
		{ op: 'lighter', ga: 1, clip: false },
		{ op: 'lighter', ga: 0.5, clip: true },
		{ op: 'destination-in', ga: 1, clip: false },
		{ op: 'destination-in', ga: 0.5, clip: true },
		{ op: 'destination-over', ga: 1, clip: false },
		{ op: 'destination-over', ga: 0.5, clip: true },
		{ op: 'multiply', ga: 1, clip: false },
		{ op: 'multiply', ga: 0.5, clip: true },
		{ op: 'source-in', ga: 1, clip: false },
		{ op: 'source-in', ga: 0.5, clip: true },
		{ op: 'source-out', ga: 1, clip: false },
		{ op: 'source-out', ga: 0.5, clip: true },
		{ op: 'source-atop', ga: 1, clip: false },
		{ op: 'source-atop', ga: 0.5, clip: true },
		{ op: 'destination-atop', ga: 1, clip: false },
		{ op: 'destination-atop', ga: 0.5, clip: true },
		{ op: 'xor', ga: 1, clip: false },
		{ op: 'xor', ga: 0.5, clip: true },
		{ op: 'screen', ga: 1, clip: false },
		{ op: 'screen', ga: 0.5, clip: true },
		{ op: 'darken', ga: 1, clip: false },
		{ op: 'darken', ga: 0.5, clip: true },
		{ op: 'lighten', ga: 1, clip: false },
		{ op: 'lighten', ga: 0.5, clip: true },
		{ op: 'overlay', ga: 1, clip: false },
		{ op: 'overlay', ga: 0.5, clip: true },
		{ op: 'color-dodge', ga: 1, clip: false },
		{ op: 'color-dodge', ga: 0.5, clip: true },
		{ op: 'color-burn', ga: 1, clip: false },
		{ op: 'color-burn', ga: 0.5, clip: true },
		{ op: 'hard-light', ga: 1, clip: false },
		{ op: 'hard-light', ga: 0.5, clip: true },
		{ op: 'soft-light', ga: 1, clip: false },
		{ op: 'soft-light', ga: 0.5, clip: true },
		{ op: 'difference', ga: 1, clip: false },
		{ op: 'difference', ga: 0.5, clip: true },
		{ op: 'exclusion', ga: 1, clip: false },
		{ op: 'exclusion', ga: 0.5, clip: true },
		{ op: 'hue', ga: 1, clip: false },
		{ op: 'hue', ga: 0.5, clip: true },
		{ op: 'saturation', ga: 1, clip: false },
		{ op: 'saturation', ga: 0.5, clip: true },
		{ op: 'color', ga: 1, clip: false },
		{ op: 'color', ga: 0.5, clip: true },
		{ op: 'luminosity', ga: 1, clip: false },
		{ op: 'luminosity', ga: 0.5, clip: true },
	];

	for (const tc of cases) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#224466';
			ctx.fillRect(28, 0, 28, ch);
			ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
			ctx.fillRect(56, 0, 40, ch);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(14, 10, 62, 48);
				ctx.clip();
			}
			ctx.translate(48, 36);
			ctx.rotate(0.4);
			ctx.globalCompositeOperation = tc.op;
			ctx.globalAlpha = tc.ga;
			return { c, ctx };
		};

		const fast = make();
		fast.ctx.drawImage(src, -20, -14, 40, 28);

		const ref = make();
		const sBuf = src.getPixelBuffer();
		const clipMask = ref.ctx._ensureClipMask();
		const inv = ref.ctx._ctmMatrix().inverse();
		for (let py = 0; py < ch; py++) {
			for (let px = 0; px < cw; px++) {
				const pIdx = py * cw + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const tx = px + 0.5;
				const ty = py + 0.5;
				const u = (inv.a * tx + inv.c * ty + inv.e + 20) / 40;
				const v = (inv.b * tx + inv.d * ty + inv.f + 14) / 28;
				if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
				const ix = Math.floor(u * sw);
				const iy = Math.floor(v * sh);
				const sOff = (iy * sw + ix) * 4;
				ref.ctx._blendPixel(
					pIdx * 4,
					sBuf[sOff],
					sBuf[sOff + 1],
					sBuf[sOff + 2],
					(sBuf[sOff + 3] / 255) * tc.ga,
				);
			}
		}

		assert.deepEqual(
			fast.c.getPixelBuffer(),
			ref.c.getPixelBuffer(),
			`rotated ${tc.op} ga=${tc.ga} clip=${tc.clip}`,
		);
	}
});

test('drawImage copy globalAlpha < 1 preserves RGB when sa === 0 across 1:1, scaled, and rotated paths', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const sw = 12;
	const sh = 12;
	const src = new VirtualOffscreenCanvas(sw, sh);
	const sBuf = src.getPixelBuffer();
	for (let i = 0; i < sBuf.length; i += 4) {
		sBuf[i] = 254;
		sBuf[i + 1] = 120;
		sBuf[i + 2] = 60;
		sBuf[i + 3] = 0;
	}

	const cw = 48;
	const ch = 48;
	for (const mode of ['1to1', 'scaled', 'rotated']) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(cw, ch);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#112233';
			ctx.fillRect(0, 0, cw, ch);
			ctx.globalCompositeOperation = 'copy';
			ctx.globalAlpha = 0.5;
			if (mode === 'rotated') {
				ctx.translate(24, 24);
				ctx.rotate(0.4);
			}
			const dx = mode === 'rotated' ? -12 : 4;
			const dy = mode === 'rotated' ? -12 : 4;
			const dw = mode === 'scaled' ? 24 : mode === 'rotated' ? 24 : sw;
			const dh = mode === 'scaled' ? 24 : mode === 'rotated' ? 24 : sh;
			if (!useRef) {
				ctx.drawImage(src, dx, dy, dw, dh);
			} else {
				const inv = ctx._ctmMatrix().inverse();
				for (let py = 0; py < ch; py++) {
					for (let px = 0; px < cw; px++) {
						const tx = px + 0.5;
						const ty = py + 0.5;
						const u = (inv.a * tx + inv.c * ty + inv.e - dx) / dw;
						const v = (inv.b * tx + inv.d * ty + inv.f - dy) / dh;
						if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
						const ix = Math.floor(u * sw);
						const iy = Math.floor(v * sh);
						const sOff = (iy * sw + ix) * 4;
						ctx._blendPixel(
							(py * cw + px) * 4,
							sBuf[sOff],
							sBuf[sOff + 1],
							sBuf[sOff + 2],
							(sBuf[sOff + 3] / 255) * 0.5,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `copy sa=0 RGB parity (${mode})`);
	}
});
