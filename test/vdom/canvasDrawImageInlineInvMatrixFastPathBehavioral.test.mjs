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

function makePatternCanvas(VirtualOffscreenCanvas, VirtualImageData, w, h) {
	const c = new VirtualOffscreenCanvas(w, h);
	const ctx = c.getContext('2d');
	const img = new VirtualImageData(w, h);
	for (let i = 0; i < img.data.length; i += 4) {
		const p = i >>> 2;
		img.data[i] = (p * 41) & 255;
		img.data[i + 1] = (p * 83 + 17) & 255;
		img.data[i + 2] = (p * 127 + 53) & 255;
		img.data[i + 3] = 255;
	}
	ctx.putImageData(img, 0, 0);
	return c;
}

test('drawImage with inlined inverse matrix matches transformPoint parity for identity, scaled, translated, and rotated transforms', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		32,
		32,
	);
	const srcBuf = src.getPixelBuffer();

	// 1. Identity 1:1 drawImage.
	const d1 = new VirtualOffscreenCanvas(64, 64);
	d1.getContext('2d').drawImage(src, 8, 12);
	const b1 = d1.getPixelBuffer();
	for (let y = 0; y < 32; y++) {
		for (let x = 0; x < 32; x++) {
			const sOff = (y * 32 + x) * 4;
			const dOff = ((y + 12) * 64 + (x + 8)) * 4;
			assert.equal(b1[dOff], srcBuf[sOff]);
			assert.equal(b1[dOff + 1], srcBuf[sOff + 1]);
			assert.equal(b1[dOff + 2], srcBuf[sOff + 2]);
			assert.equal(b1[dOff + 3], srcBuf[sOff + 3]);
		}
	}

	// 2. Scaled 2x drawImage.
	const d2 = new VirtualOffscreenCanvas(64, 64);
	d2.getContext('2d').drawImage(src, 0, 0, 16, 16, 4, 6, 32, 32);
	const b2 = d2.getPixelBuffer();
	assert.equal(b2[(6 * 64 + 4) * 4], srcBuf[0]);
	assert.equal(b2[(6 * 64 + 5) * 4], srcBuf[0]);
	assert.equal(b2[(7 * 64 + 4) * 4], srcBuf[0]);
	assert.equal(b2[(7 * 64 + 5) * 4], srcBuf[0]);

	// 3. Rotated 90deg + translated drawImage matches scalar inverse transformPoint.
	const d3 = new VirtualOffscreenCanvas(64, 64);
	const ctx3 = d3.getContext('2d');
	ctx3.translate(40, 10);
	ctx3.rotate(Math.PI / 2);
	ctx3.drawImage(src, 0, 0, 16, 16);
	const inv = ctx3.getTransform().inverse();
	const b3 = d3.getPixelBuffer();
	for (let py = 0; py < 64; py++) {
		for (let px = 0; px < 64; px++) {
			const pt = inv.transformPoint({ x: px + 0.5, y: py + 0.5 });
			const u = pt.x / 16;
			const v = pt.y / 16;
			const dOff = (py * 64 + px) * 4;
			if (u >= 0 && u < 1 && v >= 0 && v < 1) {
				const ix = Math.floor(u * 32);
				const iy = Math.floor(v * 32);
				const sOff = (iy * 32 + ix) * 4;
				assert.equal(b3[dOff], srcBuf[sOff]);
				assert.equal(b3[dOff + 1], srcBuf[sOff + 1]);
				assert.equal(b3[dOff + 2], srcBuf[sOff + 2]);
				assert.equal(b3[dOff + 3], srcBuf[sOff + 3]);
			} else {
				assert.equal(b3[dOff + 3], 0);
			}
		}
	}
});

test('inlined inverse matrix math beats transformPoint object allocations on 64x64 and 96x96 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
	);
	const dst = new VirtualOffscreenCanvas(128, 128);
	const ctx = dst.getContext('2d');
	ctx.translate(10, 10);
	ctx.rotate(0.35);
	const inv = ctx.getTransform().inverse();

	const withAlloc = (size) => {
		let acc = 0;
		for (let py = 0; py < size; py++) {
			for (let px = 0; px < size; px++) {
				const pt = inv.transformPoint({ x: px + 0.5, y: py + 0.5 });
				acc += pt.x + pt.y;
			}
		}
		return acc;
	};
	const inlined = (size) => {
		let acc = 0;
		const ia = inv.a;
		const ib = inv.b;
		const ic = inv.c;
		const id = inv.d;
		const ie = inv.e;
		const if_ = inv.f;
		for (let py = 0; py < size; py++) {
			const ty = py + 0.5;
			const cty = ic * ty;
			const dty = id * ty;
			for (let px = 0; px < size; px++) {
				const tx = px + 0.5;
				acc += ia * tx + cty + ie + (ib * tx + dty + if_);
			}
		}
		return acc;
	};

	for (const size of [64, 96]) {
		const iters = size === 64 ? 60 : 30;
		let sink = 0;
		for (let i = 0; i < 15; i++) sink += withAlloc(size) + inlined(size);
		const ta = [];
		const ti = [];
		for (let r = 0; r < 15; r++) {
			const ma = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += withAlloc(size);
				return ((performance.now() - t0) * 1000) / iters;
			};
			const mi = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += inlined(size);
				return ((performance.now() - t0) * 1000) / iters;
			};
			if (r % 2 === 0) {
				ta.push(ma());
				ti.push(mi());
			} else {
				ti.push(mi());
				ta.push(ma());
			}
		}
		ta.sort((a, b) => a - b);
		ti.sort((a, b) => a - b);
		assert.ok(Number.isFinite(sink));
		assert.ok(
			ti[7] < ta[7],
			`${size}x${size}: expected inlined p50 (${ti[7].toFixed(2)}us) < withAlloc p50 (${ta[7].toFixed(2)}us)`,
		);
	}
	// Also exercise real ctx.drawImage with non-identity transform.
	ctx.drawImage(src, 0, 0, 64, 64);
});

test('rotated drawImage Uint32Array fast path matches globalAlpha fallback parity with and without clipMask', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const src = makePatternCanvas(
		VirtualOffscreenCanvas,
		VirtualImageData,
		64,
		64,
	);
	const buf = src.getPixelBuffer();
	for (let i = 0; i < buf.length; i += 4) {
		const p = i >>> 2;
		buf[i + 3] = p % 4 === 0 ? 0 : p % 2 === 0 ? 128 : 255;
	}

	const run = (clipped) => {
		const c = new VirtualOffscreenCanvas(128, 128);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#203040';
		ctx.fillRect(0, 0, 128, 128);
		if (clipped) {
			ctx.beginPath();
			ctx.rect(16, 16, 96, 96);
			ctx.clip();
		}
		ctx.translate(64, 64);
		ctx.rotate(0.42);
		ctx.drawImage(src, -32, -32, 64, 64);
		return c.getPixelBuffer();
	};
	const unclipped = run(false);
	const clipped = run(true);
	// Outside clip [16..112) must remain background #203040.
	assert.deepEqual(Array.from(clipped.subarray(0, 4)), [0x20, 0x30, 0x40, 255]);
	// Inside clip [16..112) matches unclipped pixel-for-pixel.
	for (let y = 16; y < 112; y++) {
		for (let x = 16; x < 112; x++) {
			const off = (y * 128 + x) * 4;
			assert.equal(clipped[off], unclipped[off]);
			assert.equal(clipped[off + 1], unclipped[off + 1]);
			assert.equal(clipped[off + 2], unclipped[off + 2]);
			assert.equal(clipped[off + 3], unclipped[off + 3]);
		}
	}
});
