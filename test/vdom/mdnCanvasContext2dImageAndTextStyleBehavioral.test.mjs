import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnCanvasGraphics.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualCanvasRenderingContext2D createImageData and putImageData round-trip RGBA bytes', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(8, 8);
	const ctx = canvas.getContext('2d');

	const img = ctx.createImageData(2, 2);
	assert.equal(img.width, 2);
	assert.equal(img.height, 2);
	assert.equal(img.data.length, 16);

	img.data[0] = 10;
	img.data[1] = 20;
	img.data[2] = 30;
	img.data[3] = 255;
	ctx.putImageData(img, 3, 4);

	const out = ctx.getImageData(3, 4, 1, 1).data;
	assert.deepEqual([...out], [10, 20, 30, 255]);
	assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], [0, 0, 0, 0]);
});

test('VirtualCanvasRenderingContext2D validates font, textAlign, textBaseline, and composite op', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(16, 16);
	const ctx = canvas.getContext('2d');

	ctx.textAlign = 'center';
	assert.equal(ctx.textAlign, 'center');
	ctx.textAlign = 'invalid';
	assert.equal(ctx.textAlign, 'center');

	ctx.textBaseline = 'middle';
	assert.equal(ctx.textBaseline, 'middle');
	ctx.textBaseline = 'bogus';
	assert.equal(ctx.textBaseline, 'middle');

	ctx.font = 'bold 20px monospace';
	assert.equal(ctx.font, 'bold 20px monospace');

	ctx.globalCompositeOperation = 'multiply';
	assert.equal(ctx.globalCompositeOperation, 'multiply');

	const grad = ctx.createLinearGradient(0, 0, 16, 0);
	assert.ok(grad);
	const rgrad = ctx.createRadialGradient(8, 8, 1, 8, 8, 8);
	assert.ok(rgrad);
});
