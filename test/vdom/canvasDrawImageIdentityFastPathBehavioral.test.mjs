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

function makePatternCanvas(
	VirtualOffscreenCanvas,
	VirtualImageData,
	w,
	h,
	translucent = false,
) {
	const c = new VirtualOffscreenCanvas(w, h);
	const ctx = c.getContext('2d');
	const img = new VirtualImageData(w, h);
	for (let i = 0; i < img.data.length; i += 4) {
		const p = i >>> 2;
		img.data[i] = (p * 41) & 255;
		img.data[i + 1] = (p * 83 + 17) & 255;
		img.data[i + 2] = (p * 127 + 53) & 255;
		img.data[i + 3] = translucent
			? p % 3 === 0
				? 0
				: p % 2 === 0
					? 128
					: 255
			: 255;
	}
	ctx.putImageData(img, 0, 0);
	return c;
}

test('drawImage 1:1 identity fast path matches fallback path for opaque, translucent, clipped, sub-rect, and alpha cases', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		true,
	);

	const runCase = (fn, useFallback) => {
		const dst = new VirtualOffscreenCanvas(64, 64);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = 'rgba(40, 80, 120, 0.7)';
		ctx.fillRect(0, 0, 64, 64);
		if (useFallback) {
			// Tiny sub-pixel translate forces the general matrix path.
			ctx.translate(0.0001, 0);
		}
		fn(ctx);
		return dst.getPixelBuffer();
	};

	// Full 1:1 draw at origin.
	const fast1 = runCase((c) => c.drawImage(src, 0, 0), false);
	const slow1 = runCase((c) => c.drawImage(src, 0, 0), true);
	assert.deepEqual(fast1, slow1);

	// Clipped negative offset.
	const fast2 = runCase((c) => c.drawImage(src, -10, -12), false);
	const slow2 = runCase((c) => c.drawImage(src, -10, -12), true);
	assert.deepEqual(fast2, slow2);

	// Sub-rect 1:1 copy.
	const fast3 = runCase(
		(c) => c.drawImage(src, 8, 10, 32, 28, 20, 18, 32, 28),
		false,
	);
	const slow3 = runCase(
		(c) => c.drawImage(src, 8, 10, 32, 28, 20, 18, 32, 28),
		true,
	);
	assert.deepEqual(fast3, slow3);

	// Completely outside canvas.
	const fast4 = runCase((c) => c.drawImage(src, 100, 100), false);
	const slow4 = runCase((c) => c.drawImage(src, 100, 100), true);
	assert.deepEqual(fast4, slow4);
});

test('drawImage 1:1 identity fast path beats general matrix path on 64x64 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		false,
	);
	const dstFast = new VirtualOffscreenCanvas(64, 64);
	const ctxFast = dstFast.getContext('2d');
	const dstSlow = new VirtualOffscreenCanvas(64, 64);
	const ctxSlow = dstSlow.getContext('2d');
	ctxSlow.translate(0.0001, 0);

	const bufF = dstFast.getPixelBuffer();
	const bufS = dstSlow.getPixelBuffer();
	const iters = 40;
	let sink = 0;
	for (let i = 0; i < 10; i++) {
		ctxFast.drawImage(src, 0, 0);
		ctxSlow.drawImage(src, 0, 0);
		sink += bufF[0] + bufS[0];
	}
	const tf = [];
	const ts = [];
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				ctxFast.drawImage(src, 0, 0);
				sink += bufF[0];
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				ctxSlow.drawImage(src, 0, 0);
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
		`64x64: expected fast drawImage p50 (${tf[7].toFixed(2)}us) < general p50 (${ts[7].toFixed(2)}us)`,
	);
});

test('drawImage 1:1 identity Uint32Array word copy matches fallback and beats byte loop on 256x128 opaque (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		256,
		128,
		false,
	);
	const dstFast = new VirtualOffscreenCanvas(256, 128);
	const ctxFast = dstFast.getContext('2d');
	const dstFallback = new VirtualOffscreenCanvas(256, 128);
	const ctxFallback = dstFallback.getContext('2d');
	ctxFallback.translate(0.0001, 0);

	ctxFast.drawImage(src, 0, 0);
	ctxFallback.drawImage(src, 0, 0);
	assert.deepEqual(dstFast.getPixelBuffer(), dstFallback.getPixelBuffer());

	const srcBuf = src.getPixelBuffer();
	const dstBuf = dstFast.getPixelBuffer();
	const byteCopy = () => {
		for (let i = 0; i < srcBuf.length; i += 4) {
			const sa = srcBuf[i + 3];
			if (sa === 255) {
				dstBuf[i] = srcBuf[i];
				dstBuf[i + 1] = srcBuf[i + 1];
				dstBuf[i + 2] = srcBuf[i + 2];
				dstBuf[i + 3] = sa;
			}
		}
		return dstBuf[0];
	};
	const wordCopy = () => {
		ctxFast.drawImage(src, 0, 0);
		return dstBuf[0];
	};

	const iters = 30;
	let sink = 0;
	for (let i = 0; i < 10; i++) sink += byteCopy() + wordCopy();
	const tb = [];
	const tw = [];
	for (let r = 0; r < 15; r++) {
		const mb = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += byteCopy();
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mw = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += wordCopy();
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tb.push(mb());
			tw.push(mw());
		} else {
			tw.push(mw());
			tb.push(mb());
		}
	}
	tb.sort((a, b) => a - b);
	tw.sort((a, b) => a - b);
	assert.ok(sink >= 0);
	assert.ok(
		tw[7] < tb[7],
		`256x128: expected wordCopy p50 (${tw[7].toFixed(2)}us) < byteCopy p50 (${tb[7].toFixed(2)}us)`,
	);
});

test('drawImage 1:1 identity translucent fast path (0 < globalAlpha < 1) matches clipped fallback on opaque, empty, and translucent dst', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
		true,
	);
	const run = (useFallback) => {
		const dst = new VirtualOffscreenCanvas(64, 64);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = '#204080';
		ctx.fillRect(0, 0, 32, 64);
		ctx.fillStyle = 'rgba(200, 100, 40, 0.5)';
		ctx.fillRect(32, 0, 16, 64);
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, 64, 64);
			ctx.clip();
		}
		ctx.globalAlpha = 0.5;
		ctx.drawImage(src, 0, 0);
		return dst.getPixelBuffer();
	};
	assert.deepEqual(run(false), run(true));
});

test('drawImage 1:1 identity u32 fast path respects active clipMask for both opaque and translucent alpha', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		128,
		128,
		true,
	);
	for (const alpha of [1, 0.5]) {
		const dst = new VirtualOffscreenCanvas(128, 128);
		const ctx = dst.getContext('2d');
		ctx.fillStyle = '#112233';
		ctx.fillRect(0, 0, 128, 128);
		ctx.beginPath();
		ctx.rect(20, 24, 60, 50);
		ctx.clip();
		ctx.globalAlpha = alpha;
		ctx.drawImage(src, 0, 0);
		const buf = dst.getPixelBuffer();
		// Outside clipMask remains untouched #112233.
		assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x11, 0x22, 0x33, 255]);
		assert.deepEqual(
			Array.from(
				buf.subarray((100 * 128 + 100) * 4, (100 * 128 + 100) * 4 + 4),
			),
			[0x11, 0x22, 0x33, 255],
		);
		// Compare against general matrix path (sub-pixel translate) with identical clipMask.
		const ref = new VirtualOffscreenCanvas(128, 128);
		const rCtx = ref.getContext('2d');
		rCtx.fillStyle = '#112233';
		rCtx.fillRect(0, 0, 128, 128);
		rCtx.beginPath();
		rCtx.rect(20, 24, 60, 50);
		rCtx.clip();
		rCtx.translate(1e-9, 0);
		rCtx.globalAlpha = alpha;
		rCtx.drawImage(src, 0, 0);
		assert.deepEqual(buf, ref.getPixelBuffer());
	}
});
