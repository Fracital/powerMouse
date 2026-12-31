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

test('VirtualCanvasRenderingContext2D validates lineCap, lineJoin, miterLimit, and line dash arrays', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(16, 16);
	const ctx = canvas.getContext('2d');

	ctx.lineCap = 'round';
	assert.equal(ctx.lineCap, 'round');
	ctx.lineCap = 'bogus';
	assert.equal(ctx.lineCap, 'round');

	ctx.lineJoin = 'bevel';
	assert.equal(ctx.lineJoin, 'bevel');
	ctx.lineJoin = 'bogus';
	assert.equal(ctx.lineJoin, 'bevel');

	ctx.miterLimit = 5;
	assert.equal(ctx.miterLimit, 5);
	ctx.miterLimit = 0;
	assert.equal(ctx.miterLimit, 5);
	ctx.miterLimit = Infinity;
	assert.equal(ctx.miterLimit, 5);

	// Odd-length dash array is doubled per Canvas2D spec.
	ctx.setLineDash([5, 2, 3]);
	assert.deepEqual(ctx.getLineDash(), [5, 2, 3, 5, 2, 3]);

	// Non-finite or negative entries leave dash array unchanged.
	ctx.setLineDash([4, -1]);
	assert.deepEqual(ctx.getLineDash(), [5, 2, 3, 5, 2, 3]);
	ctx.setLineDash([]);
	assert.deepEqual(ctx.getLineDash(), []);
});

test('VirtualCanvasRenderingContext2D fills path, strokes rect, and checks isPointInPath', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(20, 20);
	const ctx = canvas.getContext('2d');

	ctx.beginPath();
	ctx.rect(2, 2, 10, 10);
	assert.equal(ctx.isPointInPath(5, 5), true);
	assert.equal(ctx.isPointInPath(18, 18), false);

	ctx.fillStyle = '#00ff00';
	ctx.fill();
	assert.deepEqual([...ctx.getImageData(5, 5, 1, 1).data], [0, 255, 0, 255]);
	assert.deepEqual([...ctx.getImageData(18, 18, 1, 1).data], [0, 0, 0, 0]);
});
