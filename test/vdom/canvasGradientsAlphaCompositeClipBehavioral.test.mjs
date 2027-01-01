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

test('Canvas2D linear and radial gradients interpolate color stops across pixels', async () => {
	const { VirtualHTMLCanvasElement } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(40, 40);
	const ctx = canvas.getContext('2d');

	const lg = ctx.createLinearGradient(0, 0, 40, 0);
	lg.addColorStop(0, '#ff0000');
	lg.addColorStop(1, '#0000ff');
	ctx.fillStyle = lg;
	ctx.fillRect(0, 0, 40, 10);

	const left = Array.from(ctx.getImageData(1, 5, 1, 1).data);
	const mid = Array.from(ctx.getImageData(20, 5, 1, 1).data);
	const right = Array.from(ctx.getImageData(38, 5, 1, 1).data);
	assert.ok(left[0] > left[2]);
	assert.ok(right[2] > right[0]);
	assert.ok(mid[0] > 0 && mid[2] > 0);
	assert.equal(mid[3], 255);

	ctx.clearRect(0, 0, 40, 40);
	const rg = ctx.createRadialGradient(20, 20, 0, 20, 20, 20);
	rg.addColorStop(0, '#00ff00');
	rg.addColorStop(1, '#0000ff');
	ctx.fillStyle = rg;
	ctx.fillRect(0, 0, 40, 40);

	const center = Array.from(ctx.getImageData(20, 20, 1, 1).data);
	const edge = Array.from(ctx.getImageData(39, 20, 1, 1).data);
	assert.ok(center[1] > center[2]);
	assert.ok(edge[2] > edge[1]);
});

test('Canvas2D respects globalAlpha, globalCompositeOperation, clip, and fill rules', async () => {
	const { VirtualHTMLCanvasElement, VirtualPath2D } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(40, 40);
	const ctx = canvas.getContext('2d');

	// Solid red background, then half-alpha green overlay via source-over.
	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 20, 20);
	ctx.globalAlpha = 0.5;
	ctx.fillStyle = '#00ff00';
	ctx.fillRect(0, 0, 20, 20);
	const blended = Array.from(ctx.getImageData(5, 5, 1, 1).data);
	assert.ok(blended[0] >= 126 && blended[0] <= 129);
	assert.ok(blended[1] >= 126 && blended[1] <= 129);
	assert.equal(blended[3], 255);

	// Restore alpha and test globalCompositeOperation = 'copy' replaces pixel.
	ctx.globalAlpha = 1;
	ctx.globalCompositeOperation = 'copy';
	ctx.fillStyle = '#0000ff';
	ctx.fillRect(0, 0, 10, 10);
	assert.deepEqual(
		Array.from(ctx.getImageData(2, 2, 1, 1).data),
		[0, 0, 255, 255],
	);

	// Switch back to source-over, verify nested clip + evenodd vs nonzero.
	ctx.globalCompositeOperation = 'source-over';
	ctx.clearRect(0, 0, 40, 40);
	ctx.save();
	const c1 = new VirtualPath2D();
	c1.rect(0, 0, 30, 30);
	ctx.clip(c1);
	const p = new VirtualPath2D();
	p.rect(5, 5, 30, 30);
	p.rect(10, 10, 10, 10);
	ctx.fillStyle = '#112233';
	ctx.fill(p, 'evenodd');
	ctx.restore();

	assert.deepEqual(
		Array.from(ctx.getImageData(7, 7, 1, 1).data),
		[0x11, 0x22, 0x33, 255],
	);
	// Inner hole from evenodd stays transparent.
	assert.deepEqual(
		Array.from(ctx.getImageData(15, 15, 1, 1).data),
		[0, 0, 0, 0],
	);
	// Outside clip mask stays transparent.
	assert.deepEqual(
		Array.from(ctx.getImageData(32, 15, 1, 1).data),
		[0, 0, 0, 0],
	);

	// nonzero fills inner overlapping rect.
	ctx.clearRect(0, 0, 40, 40);
	ctx.fillStyle = '#112233';
	ctx.fill(p, 'nonzero');
	assert.deepEqual(
		Array.from(ctx.getImageData(15, 15, 1, 1).data),
		[0x11, 0x22, 0x33, 255],
	);
});
