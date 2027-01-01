import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualOffscreenCanvas,
					VirtualImageData,
				} from './src/vdom/mdnCanvasGraphics.ts';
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

function fillPattern(img) {
	const d = img.data;
	for (let i = 0; i < d.length; i += 4) {
		const p = i >>> 2;
		d[i] = (p * 37) & 255;
		d[i + 1] = (p * 73 + 11) & 255;
		d[i + 2] = (p * 131 + 29) & 255;
		d[i + 3] = (p * 17 + 128) & 255;
	}
	return img;
}

function refGetImageData(src, cw, ch, sx, sy, sw, sh, ImageDataCtor) {
	let x = Math.trunc(sx);
	let y = Math.trunc(sy);
	let w = Math.trunc(sw);
	let h = Math.trunc(sh);
	if (w < 0) {
		x += w;
		w = -w;
	}
	if (h < 0) {
		y += h;
		h = -h;
	}
	const out = new ImageDataCtor(w, h);
	for (let row = 0; row < h; row++) {
		const syPos = y + row;
		if (syPos < 0 || syPos >= ch) continue;
		for (let col = 0; col < w; col++) {
			const sxPos = x + col;
			if (sxPos < 0 || sxPos >= cw) continue;
			const sIdx = (syPos * cw + sxPos) * 4;
			const dIdx = (row * w + col) * 4;
			out.data[dIdx] = src[sIdx];
			out.data[dIdx + 1] = src[sIdx + 1];
			out.data[dIdx + 2] = src[sIdx + 2];
			out.data[dIdx + 3] = src[sIdx + 3];
		}
	}
	return out;
}

test('getImageData and putImageData row memcpy match scalar parity across 64x64, 256x128, clip, negative, and dirty-rect cases', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();

	for (const [cw, ch] of [
		[64, 64],
		[256, 128],
	]) {
		const canvas = new VirtualOffscreenCanvas(cw, ch);
		const ctx = canvas.getContext('2d');
		const full = fillPattern(new VirtualImageData(cw, ch));
		ctx.putImageData(full, 0, 0);
		const readBack = ctx.getImageData(0, 0, cw, ch);
		assert.deepEqual(readBack.data, full.data);

		const snap = new Uint8ClampedArray(canvas.getPixelBuffer());
		// Clipped edges, negative widths/heights, and completely outside.
		const cases = [
			[-5, -7, 20, 22],
			[cw - 10, ch - 8, 25, 19],
			[10, 12, -8, 15],
			[20, 25, 12, -10],
			[30, 30, -10, -12],
			[-100, -100, 10, 10],
			[cw + 5, ch + 5, 8, 8],
		];
		for (const [sx, sy, sw, sh] of cases) {
			const got = ctx.getImageData(sx, sy, sw, sh);
			const want = refGetImageData(
				snap,
				cw,
				ch,
				sx,
				sy,
				sw,
				sh,
				VirtualImageData,
			);
			assert.deepEqual(
				got.data,
				want.data,
				`getImageData(${sx},${sy},${sw},${sh})`,
			);
		}

		// Zero width or height throws IndexSizeError.
		assert.throws(() => ctx.getImageData(0, 0, 0, 10), {
			name: 'IndexSizeError',
		});
		assert.throws(() => ctx.getImageData(0, 0, 10, 0), {
			name: 'IndexSizeError',
		});
	}

	// putImageData dirty-rect, negative dirtyWidth/dirtyHeight, and clipping.
	const dstA = new VirtualOffscreenCanvas(64, 64);
	const dstB = new VirtualOffscreenCanvas(64, 64);
	const ctxA = dstA.getContext('2d');
	const patch = fillPattern(new VirtualImageData(24, 18));
	const putCases = [
		[4, 6, 3, 2, 10, 8],
		[50, 52, 2, 3, 20, 15],
		[-5, -4, 0, 0, 12, 10],
		[10, 10, 15, 12, -8, -6],
		[80, 80, 0, 0, 10, 10],
	];
	const bufB = dstB.getPixelBuffer();
	for (const [dx, dy, dirtyX, dirtyY, dirtyW, dirtyH] of putCases) {
		ctxA.putImageData(patch, dx, dy, dirtyX, dirtyY, dirtyW, dirtyH);
		// Scalar reference on dstB.
		let sx0 = Math.trunc(dirtyX);
		let sy0 = Math.trunc(dirtyY);
		let dw = Math.trunc(dirtyW);
		let dh = Math.trunc(dirtyH);
		if (dw < 0) {
			sx0 += dw;
			dw = -dw;
		}
		if (dh < 0) {
			sy0 += dh;
			dh = -dh;
		}
		const sx1 = Math.min(patch.width, sx0 + dw);
		const sy1 = Math.min(patch.height, sy0 + dh);
		sx0 = Math.max(0, sx0);
		sy0 = Math.max(0, sy0);
		for (let sy = sy0; sy < sy1; sy++) {
			const ty = Math.trunc(dy) + sy;
			if (ty < 0 || ty >= 64) continue;
			for (let sx = sx0; sx < sx1; sx++) {
				const tx = Math.trunc(dx) + sx;
				if (tx < 0 || tx >= 64) continue;
				const sIdx = (sy * patch.width + sx) * 4;
				const dIdx = (ty * 64 + tx) * 4;
				bufB[dIdx] = patch.data[sIdx];
				bufB[dIdx + 1] = patch.data[sIdx + 1];
				bufB[dIdx + 2] = patch.data[sIdx + 2];
				bufB[dIdx + 3] = patch.data[sIdx + 3];
			}
		}
		assert.deepEqual(
			dstA.getPixelBuffer(),
			bufB,
			`putImageData(${dx},${dy},${dirtyX},${dirtyY},${dirtyW},${dirtyH})`,
		);
	}
});

test('row memcpy beats per-pixel scalar copy on 64x64 and 256x128 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();

	for (const [w, h, iters] of [
		[64, 64, 200],
		[256, 128, 60],
	]) {
		const canvas = new VirtualOffscreenCanvas(w, h);
		const ctx = canvas.getContext('2d');
		const srcImg = fillPattern(new VirtualImageData(w, h));
		ctx.putImageData(srcImg, 0, 0);
		const dst = canvas.getPixelBuffer();
		const src = srcImg.data;

		const scalarPut = () => {
			for (let sy = 0; sy < h; sy++) {
				for (let sx = 0; sx < w; sx++) {
					const idx = (sy * w + sx) * 4;
					dst[idx] = src[idx];
					dst[idx + 1] = src[idx + 1];
					dst[idx + 2] = src[idx + 2];
					dst[idx + 3] = src[idx + 3];
				}
			}
			return dst[0];
		};
		const fastPut = () => {
			ctx.putImageData(srcImg, 0, 0);
			return dst[0];
		};

		let sink = 0;
		for (let i = 0; i < 20; i++) sink += scalarPut() + fastPut();
		const ts = [];
		const tf = [];
		for (let r = 0; r < 15; r++) {
			const ms = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += scalarPut();
				return ((performance.now() - t0) * 1000) / iters;
			};
			const mf = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += fastPut();
				return ((performance.now() - t0) * 1000) / iters;
			};
			if (r % 2 === 0) {
				ts.push(ms());
				tf.push(mf());
			} else {
				tf.push(mf());
				ts.push(ms());
			}
		}
		ts.sort((a, b) => a - b);
		tf.sort((a, b) => a - b);
		assert.ok(sink >= 0);
		assert.ok(
			tf[7] < ts[7],
			`${w}x${h}: expected fastPut p50 (${tf[7].toFixed(2)}us) < scalarPut p50 (${ts[7].toFixed(2)}us)`,
		);
	}
});
