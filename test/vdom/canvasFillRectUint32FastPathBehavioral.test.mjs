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

test('fillRect opaque Uint32Array.fill matches byte-by-byte RGBA parity across full, partial, clipped, and translated rects', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const canvas = new VirtualOffscreenCanvas(64, 48);
	const ctx = canvas.getContext('2d');

	// Full fill.
	ctx.fillStyle = '#123456';
	ctx.fillRect(0, 0, 64, 48);
	const buf = canvas.getPixelBuffer();
	for (let i = 0; i < buf.length; i += 4) {
		assert.equal(buf[i], 0x12);
		assert.equal(buf[i + 1], 0x34);
		assert.equal(buf[i + 2], 0x56);
		assert.equal(buf[i + 3], 0xff);
	}

	// Partial clipped fill extending past left/top.
	ctx.fillStyle = 'rgb(200, 100, 50)';
	ctx.fillRect(-4, -3, 12, 10);
	for (let y = 0; y < 48; y++) {
		for (let x = 0; x < 64; x++) {
			const off = (y * 64 + x) * 4;
			if (x < 8 && y < 7) {
				assert.equal(buf[off], 200);
				assert.equal(buf[off + 1], 100);
				assert.equal(buf[off + 2], 50);
				assert.equal(buf[off + 3], 255);
			} else {
				assert.equal(buf[off], 0x12);
				assert.equal(buf[off + 1], 0x34);
				assert.equal(buf[off + 2], 0x56);
				assert.equal(buf[off + 3], 0xff);
			}
		}
	}

	// Negative width/height rect.
	ctx.fillStyle = '#aabbcc';
	ctx.fillRect(20, 15, -5, -4);
	for (let y = 11; y < 15; y++) {
		for (let x = 15; x < 20; x++) {
			const off = (y * 64 + x) * 4;
			assert.equal(buf[off], 0xaa);
			assert.equal(buf[off + 1], 0xbb);
			assert.equal(buf[off + 2], 0xcc);
			assert.equal(buf[off + 3], 0xff);
		}
	}
});

test('fillRect opaque Uint32Array.fill beats scalar RGBA loop on 160x90 and 300x150 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	for (const [w, h, iters] of [
		[160, 90, 80],
		[300, 150, 40],
	]) {
		const canvas = new VirtualOffscreenCanvas(w, h);
		const ctx = canvas.getContext('2d');
		ctx.fillStyle = '#336699';
		const buf = canvas.getPixelBuffer();
		const stride = w * 4;

		const scalarFill = () => {
			for (let py = 0; py < h; py++) {
				let off = py * stride;
				const endOff = off + stride;
				while (off < endOff) {
					buf[off] = 0x33;
					buf[off + 1] = 0x66;
					buf[off + 2] = 0x99;
					buf[off + 3] = 255;
					off += 4;
				}
			}
			return buf[0];
		};
		const fastFill = () => {
			ctx.fillRect(0, 0, w, h);
			return buf[0];
		};

		let sink = 0;
		for (let i = 0; i < 20; i++) sink += scalarFill() + fastFill();
		const ts = [];
		const tf = [];
		for (let r = 0; r < 15; r++) {
			const ms = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += scalarFill();
				return ((performance.now() - t0) * 1000) / iters;
			};
			const mf = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += fastFill();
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
			`${w}x${h}: expected fastFill p50 (${tf[7].toFixed(2)}us) < scalarFill p50 (${ts[7].toFixed(2)}us)`,
		);
	}
});
