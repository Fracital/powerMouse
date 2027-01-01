import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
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

function extractIdat(png) {
	const parts = [];
	let off = 8;
	while (off + 8 <= png.length) {
		const len =
			((png[off] << 24) |
				(png[off + 1] << 16) |
				(png[off + 2] << 8) |
				png[off + 3]) >>>
			0;
		const type = String.fromCharCode(
			png[off + 4],
			png[off + 5],
			png[off + 6],
			png[off + 7],
		);
		if (type === 'IDAT') {
			parts.push(png.subarray(off + 8, off + 8 + len));
		}
		off += 12 + len;
		if (type === 'IEND') break;
	}
	return Buffer.concat(parts);
}

function verifyPngPixels(png, pixels, w, h) {
	assert.equal(png[0], 0x89);
	assert.equal(png[1], 0x50);
	assert.equal(png[2], 0x4e);
	assert.equal(png[3], 0x47);
	const raw = inflateSync(extractIdat(png));
	const stride = w * 4 + 1;
	assert.equal(raw.length, h * stride);
	for (let y = 0; y < h; y++) {
		const filter = raw[y * stride];
		assert.equal(filter, 0, `expected filter 0 at row ${y}`);
		const rowStart = y * stride + 1;
		assert.deepEqual(
			raw.subarray(rowStart, rowStart + w * 4),
			Buffer.from(pixels.buffer, pixels.byteOffset + y * w * 4, w * 4),
		);
	}
}

test('zlibDeflate produces valid exact PNGs across large then small canvases without stale prev entries', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	// Large canvas first to populate ZLIB_PREV_SCRATCH heavily.
	const big = new VirtualOffscreenCanvas(256, 256);
	const bCtx = big.getContext('2d');
	const grad = bCtx.createLinearGradient(0, 0, 256, 256);
	grad.addColorStop(0, '#ff3366');
	grad.addColorStop(0.5, '#33cc88');
	grad.addColorStop(1, '#2244ff');
	bCtx.fillStyle = grad;
	bCtx.fillRect(0, 0, 256, 256);
	bCtx.fillStyle = 'rgba(255, 255, 255, 0.4)';
	bCtx.fillRect(40, 40, 120, 80);
	const bigBlob = await big.convertToBlob({ type: 'image/png' });
	const bigPng = new Uint8Array(await bigBlob.arrayBuffer());
	verifyPngPixels(bigPng, big.getPixelBuffer(), 256, 256);

	// Smaller varied canvas immediately after to catch any stale prev chain bugs.
	const small = new VirtualOffscreenCanvas(37, 29);
	const sCtx = small.getContext('2d');
	const sBuf = small.getPixelBuffer();
	for (let i = 0; i < sBuf.length; i += 4) {
		const px = i >>> 2;
		sBuf[i] = (px * 37) & 255;
		sBuf[i + 1] = (px * 17 + 90) & 255;
		sBuf[i + 2] = (px * 53 + 12) & 255;
		sBuf[i + 3] = px % 5 === 0 ? 128 : 255;
	}
	void sCtx;
	const smallBlob = await small.convertToBlob({ type: 'image/png' });
	const smallPng = new Uint8Array(await smallBlob.arrayBuffer());
	verifyPngPixels(smallPng, small.getPixelBuffer(), 37, 29);
});
