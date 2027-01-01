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

function makePattern(VirtualOffscreenCanvas, VirtualImageData, w, h, alpha) {
	const c = new VirtualOffscreenCanvas(w, h);
	const img = new VirtualImageData(w, h);
	for (let i = 0; i < img.data.length; i += 4) {
		const p = i >>> 2;
		img.data[i] = (p * 37) & 255;
		img.data[i + 1] = (p * 73 + 11) & 255;
		img.data[i + 2] = (p * 131 + 29) & 255;
		img.data[i + 3] = alpha ? (p % 3 === 0 ? 0 : p % 2 === 0 ? 140 : 255) : 255;
	}
	c.getContext('2d').putImageData(img, 0, 0);
	return c;
}

test('scaled identity drawImage matches fallback path across upscale, downscale, translucent, clipped, and negative dims', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePattern(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		true,
	);

	const run = (sx, sy, sw, sh, dx, dy, dw, dh) => {
		const dst = new VirtualOffscreenCanvas(128, 128);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = 'rgba(20, 60, 100, 0.6)';
		ctx.fillRect(0, 0, 128, 128);
		const refBuf = new Uint8ClampedArray(dst.getPixelBuffer());
		const srcBuf = src.getPixelBuffer();
		const minX = Math.max(0, Math.floor(Math.min(dx, dx + dw)));
		const maxX = Math.min(127, Math.ceil(Math.max(dx, dx + dw)));
		const minY = Math.max(0, Math.floor(Math.min(dy, dy + dh)));
		const maxY = Math.min(127, Math.ceil(Math.max(dy, dy + dh)));
		for (let py = minY; py <= maxY; py++) {
			for (let px = minX; px <= maxX; px++) {
				const u = (px + 0.5 - dx) / dw;
				const v = (py + 0.5 - dy) / dh;
				if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
				const ix = Math.floor(sx + u * sw);
				const iy = Math.floor(sy + v * sh);
				if (ix < 0 || ix >= 64 || iy < 0 || iy >= 64) continue;
				const sIdx = (iy * 64 + ix) * 4;
				const dIdx = (py * 128 + px) * 4;
				const srcA = srcBuf[sIdx + 3] / 255;
				if (srcA === 0) continue;
				const dstA = refBuf[dIdx + 3] / 255;
				if (srcA === 1 || dstA === 0) {
					refBuf[dIdx] = srcBuf[sIdx];
					refBuf[dIdx + 1] = srcBuf[sIdx + 1];
					refBuf[dIdx + 2] = srcBuf[sIdx + 2];
					refBuf[dIdx + 3] = Math.max(0, Math.min(255, Math.round(srcA * 255)));
				} else {
					const outA = srcA + dstA * (1 - srcA);
					const invA = 1 / outA;
					refBuf[dIdx] = Math.max(
						0,
						Math.min(
							255,
							Math.round(
								(srcBuf[sIdx] * srcA + refBuf[dIdx] * dstA * (1 - srcA)) * invA,
							),
						),
					);
					refBuf[dIdx + 1] = Math.max(
						0,
						Math.min(
							255,
							Math.round(
								(srcBuf[sIdx + 1] * srcA +
									refBuf[dIdx + 1] * dstA * (1 - srcA)) *
									invA,
							),
						),
					);
					refBuf[dIdx + 2] = Math.max(
						0,
						Math.min(
							255,
							Math.round(
								(srcBuf[sIdx + 2] * srcA +
									refBuf[dIdx + 2] * dstA * (1 - srcA)) *
									invA,
							),
						),
					);
					refBuf[dIdx + 3] = Math.max(0, Math.min(255, Math.round(outA * 255)));
				}
			}
		}
		ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
		assert.deepEqual(dst.getPixelBuffer(), refBuf);
	};

	// Upscale 64x64 -> 128x128.
	run(0, 0, 64, 64, 0, 0, 128, 128);
	// Downscale 64x64 -> 32x24 with offset.
	run(0, 0, 64, 64, 10, 12, 32, 24);
	// Odd non-divisor downscale 64x64 -> 33x25 (tests exact midpoint pixel).
	run(0, 0, 64, 64, 10, 12, 33, 25);
	// Sub-rect clipped past edge.
	run(8, 8, 40, 40, -10, -8, 80, 72);
	// Negative destination width/height.
	run(0, 0, 64, 64, 100, 100, -64, -48);
});

test('scaled identity drawImage fast path beats general matrix path on 64->128 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePattern(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		false,
	);
	const dstFast = new VirtualOffscreenCanvas(128, 128);
	const ctxFast = dstFast.getContext('2d');
	const dstSlow = new VirtualOffscreenCanvas(128, 128);
	const ctxSlow = dstSlow.getContext('2d');
	ctxSlow.transform(1, 1e-9, 0, 1, 0, 0);

	const bufF = dstFast.getPixelBuffer();
	const bufS = dstSlow.getPixelBuffer();
	const iters = 20;
	let sink = 0;
	for (let i = 0; i < 8; i++) {
		ctxFast.drawImage(src, 0, 0, 128, 128);
		ctxSlow.drawImage(src, 0, 0, 128, 128);
		sink += bufF[0] + bufS[0];
	}
	const tf = [];
	const ts = [];
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				ctxFast.drawImage(src, 0, 0, 128, 128);
				sink += bufF[0];
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				ctxSlow.drawImage(src, 0, 0, 128, 128);
				sink += bufS[0];
			}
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
		`64->128: expected fast scaled drawImage p50 (${tf[7].toFixed(2)}us) < general p50 (${ts[7].toFixed(2)}us)`,
	);
});

test('scaled identity drawImage with globalAlpha=0.5 matches clipped fallback on opaque, empty, and translucent dst', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePattern(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		true,
	);
	const run = (useFallback) => {
		const dst = new VirtualOffscreenCanvas(192, 192);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = '#224466';
		ctx.fillRect(0, 0, 96, 192);
		ctx.fillStyle = 'rgba(200, 120, 40, 0.5)';
		ctx.fillRect(96, 0, 48, 192);
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, 192, 192);
			ctx.clip();
		}
		ctx.globalAlpha = 0.5;
		ctx.drawImage(src, 0, 0, 192, 192);
		return dst.getPixelBuffer();
	};
	assert.deepEqual(run(false), run(true));
});

test('clipped scaled identity drawImage u32 fast path respects active clipMask for opaque and globalAlpha=0.5', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePattern(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		true,
	);
	for (const alpha of [1, 0.5]) {
		const dst = new VirtualOffscreenCanvas(192, 192);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = '#102030';
		ctx.fillRect(0, 0, 192, 192);
		ctx.beginPath();
		ctx.rect(24, 30, 120, 110);
		ctx.clip();
		ctx.globalAlpha = alpha;
		ctx.drawImage(src, 0, 0, 192, 192);
		const buf = dst.getPixelBuffer();

		const ref = new VirtualOffscreenCanvas(192, 192);
		const rCtx = ref.getContext('2d');
		rCtx.fillStyle = '#102030';
		rCtx.fillRect(0, 0, 192, 192);
		rCtx.beginPath();
		rCtx.rect(24, 30, 120, 110);
		rCtx.clip();
		rCtx.translate(1e-9, 0);
		rCtx.globalAlpha = alpha;
		rCtx.drawImage(src, 0, 0, 192, 192);
		assert.deepEqual(buf, ref.getPixelBuffer());
	}
});
