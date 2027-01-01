import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvas() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHTMLCanvasElement, VirtualPath2D } from './src/vdom/mdnCanvasGraphics.ts';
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

test('Canvas2D fill solid-span fast path handles nonzero, evenodd, clip, and alpha', async () => {
	const { VirtualHTMLCanvasElement, VirtualPath2D } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(64, 64);
	const ctx = canvas.getContext('2d');

	// Opaque solid fill with nonzero rule.
	const p = new VirtualPath2D();
	p.rect(10, 10, 20, 20);
	p.rect(15, 15, 10, 10);
	ctx.fillStyle = '#3366cc';
	ctx.fill(p, 'nonzero');
	assert.deepEqual(
		Array.from(ctx.getImageData(12, 12, 1, 1).data),
		[0x33, 0x66, 0xcc, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(20, 20, 1, 1).data),
		[0x33, 0x66, 0xcc, 255],
	);
	assert.deepEqual(Array.from(ctx.getImageData(5, 5, 1, 1).data), [0, 0, 0, 0]);

	// Even-odd rule punches a hole in the inner overlapping rect.
	ctx.clearRect(0, 0, 64, 64);
	ctx.fill(p, 'evenodd');
	assert.deepEqual(
		Array.from(ctx.getImageData(12, 12, 1, 1).data),
		[0x33, 0x66, 0xcc, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(20, 20, 1, 1).data),
		[0, 0, 0, 0],
	);

	// Clip mask restricts solid-span fill.
	ctx.clearRect(0, 0, 64, 64);
	ctx.save();
	const clip = new VirtualPath2D();
	clip.rect(0, 0, 16, 64);
	ctx.clip(clip);
	const wide = new VirtualPath2D();
	wide.rect(10, 10, 30, 10);
	ctx.fillStyle = '#ff0000';
	ctx.fill(wide);
	ctx.restore();
	assert.deepEqual(
		Array.from(ctx.getImageData(12, 12, 1, 1).data),
		[255, 0, 0, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(25, 12, 1, 1).data),
		[0, 0, 0, 0],
	);

	// Translucent solid color falls back to blended path.
	ctx.clearRect(0, 0, 64, 64);
	ctx.globalAlpha = 0.5;
	ctx.fillStyle = '#00ff00';
	ctx.fill(wide);
	const px = Array.from(ctx.getImageData(15, 15, 1, 1).data);
	assert.equal(px[1], 255);
	assert.ok(px[3] >= 127 && px[3] <= 128);
});

test('Canvas2D fillRect opaque unclipped fast path writes exact pixels and respects clip/alpha', async () => {
	const { VirtualHTMLCanvasElement, VirtualPath2D } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(64, 64);
	const ctx = canvas.getContext('2d');

	ctx.fillStyle = '#123456';
	ctx.fillRect(8, 12, 10, 6);
	assert.deepEqual(
		Array.from(ctx.getImageData(8, 12, 1, 1).data),
		[0x12, 0x34, 0x56, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(17, 17, 1, 1).data),
		[0x12, 0x34, 0x56, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(18, 12, 1, 1).data),
		[0, 0, 0, 0],
	);

	// Clipped fillRect falls back to clip-aware loop.
	ctx.save();
	const clip = new VirtualPath2D();
	clip.rect(0, 0, 10, 64);
	ctx.clip(clip);
	ctx.fillStyle = '#abcdef';
	ctx.fillRect(8, 12, 10, 6);
	ctx.restore();
	assert.deepEqual(
		Array.from(ctx.getImageData(9, 13, 1, 1).data),
		[0xab, 0xcd, 0xef, 255],
	);
	assert.deepEqual(
		Array.from(ctx.getImageData(12, 13, 1, 1).data),
		[0x12, 0x34, 0x56, 255],
	);
});
