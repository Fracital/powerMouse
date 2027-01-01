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

test('fillRect destination-out and destination-in u32 fast paths match _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const op of [
		'destination-out',
		'destination-in',
		'lighter',
		'source-in',
		'source-atop',
		'destination-over',
		'source-out',
		'xor',
		'destination-atop',
	]) {
		for (const ga of [0, 0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					// Empty left, opaque middle, partial alpha right
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = '#ee6622';
					return { c, ctx };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const fc = ref.ctx._state.fillColor;
				const sa = fc.a * ga;
				const clipMask = ref.ctx._ensureClipMask();
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});

test('fillRect 256-LUT CSS blend mode u32 fast path matches _blendPixel across all 11 separable modes', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;
	const modes = [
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
	];

	for (const op of modes) {
		for (const ga of [0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = 'rgba(180, 100, 60, 0.8)';
					return { c, ctx };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const fc = ref.ctx._state.fillColor;
				const sa = fc.a * ga;
				const clipMask = ref.ctx._ensureClipMask();
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});

test('fillRect HSL blend modes (hue, saturation) match scalar setSat reference after 3-sort', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;

	const refSetSat = (r, g, b, s) => {
		const arr = [r, g, b];
		const idx = [0, 1, 2].sort((a, bIdx) => arr[a] - arr[bIdx]);
		const [lo, mid, hi] = idx;
		if (arr[hi] > arr[lo]) {
			arr[mid] = ((arr[mid] - arr[lo]) * s) / (arr[hi] - arr[lo]);
			arr[hi] = s;
		} else {
			arr[mid] = 0;
			arr[hi] = 0;
		}
		arr[lo] = 0;
		return arr;
	};
	const lum = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
	const sat = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b);
	const clipCol = (r, g, b) => {
		const l = lum(r, g, b);
		const n = Math.min(r, g, b);
		const x = Math.max(r, g, b);
		if (n < 0) {
			const d = l - n;
			r = l + ((r - l) * l) / d;
			g = l + ((g - l) * l) / d;
			b = l + ((b - l) * l) / d;
		}
		if (x > 1) {
			const d = x - l;
			r = l + ((r - l) * (1 - l)) / d;
			g = l + ((g - l) * (1 - l)) / d;
			b = l + ((b - l) * (1 - l)) / d;
		}
		const c01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
		return [c01(r), c01(g), c01(b)];
	};
	const setLum = (r, g, b, l) => {
		const d = l - lum(r, g, b);
		return clipCol(r + d, g + d, b + d);
	};

	for (const op of ['hue', 'saturation']) {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#224466';
		ctx.fillRect(0, 0, 22, h);
		ctx.fillStyle = '#cc5533';
		ctx.fillRect(22, 0, 22, h);
		ctx.fillStyle = '#888888';
		ctx.fillRect(44, 0, 20, h);
		ctx.globalCompositeOperation = op;
		ctx.fillStyle = 'rgba(180, 100, 60, 0.8)';
		const before = new Uint8ClampedArray(c.getPixelBuffer());
		ctx.fillRect(0, 0, w, h);
		const after = c.getPixelBuffer();
		for (let i = 0; i < w * h * 4; i += 4) {
			const dr = before[i] / 255;
			const dg = before[i + 1] / 255;
			const db = before[i + 2] / 255;
			const sr = 180 / 255;
			const sg = 100 / 255;
			const sb = 60 / 255;
			const [br, bg, bb] =
				op === 'hue'
					? setLum(...refSetSat(sr, sg, sb, sat(dr, dg, db)), lum(dr, dg, db))
					: setLum(...refSetSat(dr, dg, db, sat(sr, sg, sb)), lum(dr, dg, db));
			const clampB = (v) => Math.max(0, Math.min(255, Math.round(v)));
			const er = clampB(0.2 * before[i] + 0.8 * br * 255);
			const eg = clampB(0.2 * before[i + 1] + 0.8 * bg * 255);
			const eb = clampB(0.2 * before[i + 2] + 0.8 * bb * 255);
			assert.equal(after[i], er, `${op} r at ${i}`);
			assert.equal(after[i + 1], eg, `${op} g at ${i}`);
			assert.equal(after[i + 2], eb, `${op} b at ${i}`);
			assert.equal(after[i + 3], 255, `${op} a at ${i}`);
		}
	}
});

test('fillRect zero-alloc HSL blend mode u32 fast path matches _blendPixel across hue, saturation, color, and luminosity', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const op of ['hue', 'saturation', 'color', 'luminosity']) {
		for (const ga of [0, 0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(24, 0, 24, h);
					ctx.fillStyle = '#cc5533';
					ctx.fillRect(48, 0, 24, h);
					ctx.fillStyle = 'rgba(136, 136, 136, 0.45)';
					ctx.fillRect(72, 0, 24, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = 'rgba(180, 100, 60, 0.8)';
					return { c, ctx };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const fc = ref.ctx._state.fillColor;
				const sa = fc.a * ga;
				const clipMask = ref.ctx._ensureClipMask();
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
