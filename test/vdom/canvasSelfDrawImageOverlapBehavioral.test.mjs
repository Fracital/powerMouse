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
