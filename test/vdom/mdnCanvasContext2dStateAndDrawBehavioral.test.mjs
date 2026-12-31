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

test('VirtualCanvasRenderingContext2D manages save/restore stack and style guards', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(16, 16);
	const ctx = canvas.getContext('2d');
	assert.ok(ctx);

	ctx.fillStyle = '#ff0000';
	ctx.globalAlpha = 0.5;
	ctx.lineWidth = 3;
	ctx.save();

	ctx.fillStyle = '#00ff00';
	ctx.globalAlpha = 2; // out-of-range ignored
	assert.equal(ctx.globalAlpha, 0.5);
	ctx.lineWidth = -1; // non-positive ignored
	assert.equal(ctx.lineWidth, 3);
	ctx.lineWidth = 7;
	assert.equal(ctx.lineWidth, 7);

	ctx.restore();
	assert.equal(ctx.fillStyle, '#ff0000');
	assert.equal(ctx.lineWidth, 3);
});

test('VirtualCanvasRenderingContext2D fillRect, clearRect, and getImageData round-trip pixels', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(8, 8);
	const ctx = canvas.getContext('2d');

	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 4, 4);

	const inside = ctx.getImageData(1, 1, 1, 1).data;
	assert.deepEqual([...inside], [255, 0, 0, 255]);

	const outside = ctx.getImageData(6, 6, 1, 1).data;
	assert.deepEqual([...outside], [0, 0, 0, 0]);

	ctx.clearRect(0, 0, 4, 4);
	const cleared = ctx.getImageData(1, 1, 1, 1).data;
	assert.deepEqual([...cleared], [0, 0, 0, 0]);
});
