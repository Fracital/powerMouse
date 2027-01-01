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

test('overlapping self drawImage snapshots source pixels before writing', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	// Repro from E3888: x0=red, x1=green, drawImage(c, 1, 0) -> x1=red, x2=green.
	const c = new VirtualOffscreenCanvas(4, 1);
	const ctx = c.getContext('2d');
	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 1, 1);
	ctx.fillStyle = '#00ff00';
	ctx.fillRect(1, 0, 1, 1);
	ctx.drawImage(c, 1, 0);
	const buf = c.getPixelBuffer();
	assert.deepEqual(Array.from(buf.subarray(0, 4)), [255, 0, 0, 255]);
	assert.deepEqual(Array.from(buf.subarray(4, 8)), [255, 0, 0, 255]);
	assert.deepEqual(Array.from(buf.subarray(8, 12)), [0, 255, 0, 255]);

	// Also verify overlapping vertical self-drawImage.
	const v = new VirtualOffscreenCanvas(1, 4);
	const vctx = v.getContext('2d');
	vctx.fillStyle = '#0000ff';
	vctx.fillRect(0, 0, 1, 1);
	vctx.fillStyle = '#ffff00';
	vctx.fillRect(0, 1, 1, 1);
	vctx.drawImage(v, 0, 1);
	const vbuf = v.getPixelBuffer();
	assert.deepEqual(Array.from(vbuf.subarray(0, 4)), [0, 0, 255, 255]);
	assert.deepEqual(Array.from(vbuf.subarray(4, 8)), [0, 0, 255, 255]);
	assert.deepEqual(Array.from(vbuf.subarray(8, 12)), [255, 255, 0, 255]);
});

test('1:1 self-scroll drawImage on 64x64 and 128x128 matches fallback path parity', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	for (const size of [64, 128]) {
		const make = () => {
			const c = new VirtualOffscreenCanvas(size, size);
			const ctx = c.getContext('2d');
			const buf = c.getPixelBuffer();
			for (let i = 0; i < buf.length; i += 4) {
				const p = i >>> 2;
				buf[i] = (p * 31) & 255;
				buf[i + 1] = (p * 67 + 13) & 255;
				buf[i + 2] = (p * 113 + 41) & 255;
				buf[i + 3] = 255;
			}
			return { c, ctx };
		};
		const fast = make();
		const slow = make();
		slow.ctx.translate(0.0001, 0);
		fast.ctx.drawImage(fast.c, 8, 4);
		slow.ctx.drawImage(slow.c, 8, 4);
		assert.deepEqual(fast.c.getPixelBuffer(), slow.c.getPixelBuffer());
	}
});
