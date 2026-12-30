import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnCanvasGraphics.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('Canvas2D drawImage, getImageData, and putImageData guard NaN/Infinity args', async () => {
	const { VirtualOffscreenCanvas, VirtualImageData } = await loadModule();
	const canvas = new VirtualOffscreenCanvas(8, 8);
	const ctx = canvas.getContext('2d');
	assert.ok(ctx);

	const src = new VirtualOffscreenCanvas(4, 4);
	const sctx = src.getContext('2d');
	assert.ok(sctx);
	sctx.fillStyle = '#ff0000';
	sctx.fillRect(0, 0, 4, 4);

	// drawImage with NaN/Infinity must no-op without mutating destination pixels
	ctx.drawImage(src, Number.NaN, 0);
	ctx.drawImage(src, 0, Number.POSITIVE_INFINITY, 4, 4);
	ctx.drawImage(src, 0, 0, 4, 4, 0, 0, Number.NaN, 4);
	assert.equal(canvas.getPixelBuffer()[0], 0);
	assert.equal(canvas.getPixelBuffer()[3], 0);

	// getImageData with NaN/Infinity sx/sy normalizes to 0; NaN sw throws IndexSizeError
	assert.throws(() => ctx.getImageData(0, 0, Number.NaN, 4), {
		name: 'IndexSizeError',
	});
	const img = ctx.getImageData(Number.NaN, Number.POSITIVE_INFINITY, 2, 2);
	assert.equal(img.width, 2);
	assert.equal(img.height, 2);

	// putImageData with NaN/Infinity dx/dy normalizes to 0 and writes pixel (0,0)
	const red = new VirtualImageData(1, 1);
	red.data.set([255, 0, 0, 255]);
	ctx.putImageData(red, Number.NaN, Number.NEGATIVE_INFINITY);
	assert.equal(canvas.getPixelBuffer()[0], 255);
	assert.equal(canvas.getPixelBuffer()[3], 255);
});
