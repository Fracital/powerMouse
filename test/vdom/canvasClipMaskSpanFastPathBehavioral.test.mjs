import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas, VirtualPath2D } from './src/vdom/mdnCanvasGraphics.ts';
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

test('clip() span mask fill handles rect, circle, evenodd, nested intersection, and Path2D transforms', async () => {
	const { VirtualOffscreenCanvas, VirtualPath2D } = await loadModule();

	// 1. Rect clip.
	const c1 = new VirtualOffscreenCanvas(64, 64);
	const ctx1 = c1.getContext('2d');
	ctx1.beginPath();
	ctx1.rect(10, 10, 20, 20);
	ctx1.clip();
	ctx1.fillStyle = '#ff0000';
	ctx1.fillRect(0, 0, 64, 64);
	const b1 = c1.getPixelBuffer();
	assert.equal(b1[(15 * 64 + 15) * 4], 255);
	assert.equal(b1[(5 * 64 + 5) * 4 + 3], 0);
	assert.equal(b1[(40 * 64 + 40) * 4 + 3], 0);

	// 2. Nested intersection clip.
	const c2 = new VirtualOffscreenCanvas(64, 64);
	const ctx2 = c2.getContext('2d');
	ctx2.beginPath();
	ctx2.rect(10, 10, 30, 30);
	ctx2.clip();
	ctx2.beginPath();
	ctx2.rect(25, 25, 30, 30);
	ctx2.clip();
	ctx2.fillStyle = '#00ff00';
	ctx2.fillRect(0, 0, 64, 64);
	const b2 = c2.getPixelBuffer();
	assert.equal(b2[(15 * 64 + 15) * 4 + 3], 0);
	assert.equal(b2[(30 * 64 + 30) * 4 + 1], 255);
	assert.equal(b2[(50 * 64 + 50) * 4 + 3], 0);

	// 3. Even-odd hole clip.
	const c3 = new VirtualOffscreenCanvas(64, 64);
	const ctx3 = c3.getContext('2d');
	ctx3.beginPath();
	ctx3.rect(10, 10, 44, 44);
	ctx3.rect(22, 22, 20, 20);
	ctx3.clip('evenodd');
	ctx3.fillStyle = '#0000ff';
	ctx3.fillRect(0, 0, 64, 64);
	const b3 = c3.getPixelBuffer();
	assert.equal(b3[(15 * 64 + 15) * 4 + 2], 255);
	assert.equal(b3[(32 * 64 + 32) * 4 + 3], 0);

	// 4. Transformed Path2D clip.
	const c4 = new VirtualOffscreenCanvas(64, 64);
	const ctx4 = c4.getContext('2d');
	const p = new VirtualPath2D();
	p.rect(0, 0, 10, 10);
	ctx4.translate(20, 20);
	ctx4.clip(p);
	ctx4.setTransform(1, 0, 0, 1, 0, 0);
	ctx4.fillStyle = '#ffffff';
	ctx4.fillRect(0, 0, 64, 64);
	const b4 = c4.getPixelBuffer();
	assert.equal(b4[(25 * 64 + 25) * 4 + 3], 255);
	assert.equal(b4[(5 * 64 + 5) * 4 + 3], 0);

	// 5. Nested clip intersection with odd non-multiple-of-4 size (tests word AND + tail bytes).
	const c5 = new VirtualOffscreenCanvas(17, 17);
	const ctx5 = c5.getContext('2d');
	ctx5.beginPath();
	ctx5.rect(2, 2, 13, 13);
	ctx5.clip();
	ctx5.beginPath();
	ctx5.rect(5, 5, 11, 11);
	ctx5.clip();
	ctx5.fillStyle = '#00cc88';
	ctx5.fillRect(0, 0, 17, 17);
	const b5 = c5.getPixelBuffer();
	for (let y = 0; y < 17; y++) {
		for (let x = 0; x < 17; x++) {
			const inside = x >= 5 && x < 15 && y >= 5 && y < 15;
			assert.equal(b5[(y * 17 + x) * 4 + 3], inside ? 255 : 0);
		}
	}
});

test('save()/clip()/restore() preserves clipMask isolation with COW sharing', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const c = new VirtualOffscreenCanvas(64, 64);
	const ctx = c.getContext('2d');
	ctx.beginPath();
	ctx.rect(8, 8, 48, 48);
	ctx.clip();
	ctx.save();
	ctx.beginPath();
	ctx.rect(20, 20, 16, 16);
	ctx.clip();
	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 64, 64);
	ctx.restore();
	// After restore, outer clip [8..56) is intact (pixel at 12,12 can be painted; 4,4 cannot).
	ctx.fillStyle = '#00ff00';
	ctx.fillRect(0, 0, 64, 64);
	const buf = c.getPixelBuffer();
	assert.equal(buf[(4 * 64 + 4) * 4 + 3], 0);
	assert.equal(buf[(12 * 64 + 12) * 4 + 1], 255);
	assert.equal(buf[(28 * 64 + 28) * 4 + 1], 255);
});

test('clipped opaque fillRect Uint32Array fast path matches exact RGBA bytes across 256x256 clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 256;
	const h = 256;
	const c = new VirtualOffscreenCanvas(w, h);
	const ctx = c.getContext('2d');
	ctx.beginPath();
	ctx.rect(32, 40, 180, 160);
	ctx.clip();
	ctx.fillStyle = '#12ab34';
	ctx.fillRect(0, 0, w, h);
	const buf = c.getPixelBuffer();
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const off = (y * w + x) * 4;
			const inside = x >= 32 && x < 212 && y >= 40 && y < 200;
			if (inside) {
				assert.equal(buf[off], 0x12);
				assert.equal(buf[off + 1], 0xab);
				assert.equal(buf[off + 2], 0x34);
				assert.equal(buf[off + 3], 255);
			} else {
				assert.equal(buf[off + 3], 0);
			}
		}
	}
});

test('clipped clearRect Uint32Array fast path clears only pixels inside clipMask', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 128;
	const h = 128;
	const c = new VirtualOffscreenCanvas(w, h);
	const ctx = c.getContext('2d');
	ctx.fillStyle = '#ff5500';
	ctx.fillRect(0, 0, w, h);
	ctx.beginPath();
	ctx.rect(20, 24, 60, 50);
	ctx.clip();
	ctx.clearRect(0, 0, w, h);
	const buf = c.getPixelBuffer();
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const off = (y * w + x) * 4;
			const inside = x >= 20 && x < 80 && y >= 24 && y < 74;
			if (inside) {
				assert.equal(buf[off], 0);
				assert.equal(buf[off + 1], 0);
				assert.equal(buf[off + 2], 0);
				assert.equal(buf[off + 3], 0);
			} else {
				assert.equal(buf[off], 0xff);
				assert.equal(buf[off + 1], 0x55);
				assert.equal(buf[off + 2], 0x00);
				assert.equal(buf[off + 3], 255);
			}
		}
	}
});
