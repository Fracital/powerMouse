import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvas() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHTMLCanvasElement } from './src/vdom/mdnCanvasGraphics.ts';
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

test('Canvas2D createImageData, putImageData, and getImageData roundtrip with bounds', async () => {
	const { VirtualHTMLCanvasElement } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(20, 20);
	const ctx = canvas.getContext('2d');

	const img = ctx.createImageData(4, 3);
	assert.equal(img.width, 4);
	assert.equal(img.height, 3);
	assert.equal(img.data.length, 48);

	// Fill pixels with known RGBA pattern.
	for (let i = 0; i < img.data.length; i += 4) {
		img.data[i] = 10 + i;
		img.data[i + 1] = 20 + i;
		img.data[i + 2] = 30 + i;
		img.data[i + 3] = 255;
	}

	ctx.putImageData(img, 2, 5);
	const read = ctx.getImageData(2, 5, 4, 3);
	assert.deepEqual(Array.from(read.data), Array.from(img.data));

	// Partially out-of-bounds getImageData zero-fills outside canvas.
	const oob = ctx.getImageData(18, 18, 4, 4);
	assert.equal(oob.width, 4);
	assert.equal(oob.height, 4);
	assert.deepEqual(
		Array.from(oob.data.subarray((3 * 4 + 3) * 4)),
		[0, 0, 0, 0],
	);

	assert.throws(() => ctx.getImageData(0, 0, 0, 4));
	assert.throws(() => ctx.createImageData(0, 2));
});

test('Canvas2D clearRect, translate, scale, and rotate transform drawn pixels', async () => {
	const { VirtualHTMLCanvasElement } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(40, 40);
	const ctx = canvas.getContext('2d');

	ctx.save();
	ctx.translate(10, 8);
	ctx.scale(2, 3);
	ctx.fillStyle = '#aa5500';
	ctx.fillRect(0, 0, 5, 4);
	ctx.restore();

	// Transformed rect spans x:[10,20), y:[8,20).
	assert.deepEqual(
		Array.from(ctx.getImageData(10, 8, 1, 1).data),
		[0xaa, 0x55, 0x00, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(19, 19, 1, 1).data),
		[0xaa, 0x55, 0x00, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(20, 8, 1, 1).data),
		[0, 0, 0, 0],
	);

	// clearRect clears the interior back to transparent.
	ctx.clearRect(12, 10, 4, 4);
	assert.deepEqual(
		Array.from(ctx.getImageData(13, 11, 1, 1).data),
		[0, 0, 0, 0],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(10, 8, 1, 1).data),
		[0xaa, 0x55, 0x00, 255],
	);

	// 90-degree rotation maps (0,0)-(10,4) into (-4,0)-(0,10) around origin (20,20).
	ctx.clearRect(0, 0, 40, 40);
	ctx.save();
	ctx.translate(20, 20);
	ctx.rotate(Math.PI / 2);
	ctx.fillStyle = '#00ff88';
	ctx.fillRect(0, 0, 10, 4);
	ctx.restore();
	assert.deepEqual(
		Array.from(ctx.getImageData(18, 25, 1, 1).data),
		[0x00, 0xff, 0x88, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(25, 22, 1, 1).data),
		[0, 0, 0, 0],
	);
});
