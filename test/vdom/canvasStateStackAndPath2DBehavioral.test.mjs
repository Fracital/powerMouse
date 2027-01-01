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

test('Canvas2D save and restore isolate full drawing state stack and clip mask', async () => {
	const { VirtualHTMLCanvasElement, VirtualPath2D } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(40, 40);
	const ctx = canvas.getContext('2d');

	ctx.fillStyle = '#111111';
	ctx.strokeStyle = '#222222';
	ctx.globalAlpha = 0.8;
	ctx.lineWidth = 2;
	ctx.lineCap = 'butt';
	ctx.lineJoin = 'miter';

	ctx.save();
	ctx.translate(10, 5);
	ctx.fillStyle = '#ff0000';
	ctx.strokeStyle = '#00ff00';
	ctx.globalAlpha = 0.25;
	ctx.lineWidth = 6;
	ctx.lineCap = 'round';
	ctx.lineJoin = 'bevel';
	const clip = new VirtualPath2D();
	clip.rect(0, 0, 5, 5);
	ctx.clip(clip);

	assert.equal(ctx.fillStyle, '#ff0000');
	assert.equal(ctx.strokeStyle, '#00ff00');
	assert.equal(ctx.globalAlpha, 0.25);
	assert.equal(ctx.lineWidth, 6);
	assert.equal(ctx.lineCap, 'round');
	assert.equal(ctx.lineJoin, 'bevel');

	ctx.restore();
	assert.equal(ctx.fillStyle, '#111111');
	assert.equal(ctx.strokeStyle, '#222222');
	assert.equal(ctx.globalAlpha, 0.8);
	assert.equal(ctx.lineWidth, 2);
	assert.equal(ctx.lineCap, 'butt');
	assert.equal(ctx.lineJoin, 'miter');
	assert.equal(ctx.getTransform().e, 0);
	assert.equal(ctx.getTransform().f, 0);

	// Clip and transform from inside save() must not leak after restore().
	ctx.globalAlpha = 1;
	ctx.fillStyle = '#0000ff';
	ctx.fillRect(30, 30, 5, 5);
	assert.deepEqual(
		Array.from(ctx.getImageData(32, 32, 1, 1).data),
		[0, 0, 255, 255],
	);
});

test('Path2D supports rect, arc, quadraticCurveTo, and bezierCurveTo hit testing', async () => {
	const { VirtualHTMLCanvasElement, VirtualPath2D } = await loadCanvas();
	const canvas = new VirtualHTMLCanvasElement(80, 80);
	const ctx = canvas.getContext('2d');

	const rectPath = new VirtualPath2D();
	rectPath.rect(5, 5, 20, 15);
	assert.equal(ctx.isPointInPath(rectPath, 10, 10), true);
	assert.equal(ctx.isPointInPath(rectPath, 30, 10), false);

	const arcPath = new VirtualPath2D();
	arcPath.arc(40, 40, 12, 0, Math.PI * 2);
	assert.equal(ctx.isPointInPath(arcPath, 40, 40), true);
	assert.equal(ctx.isPointInPath(arcPath, 60, 40), false);

	const quadPath = new VirtualPath2D();
	quadPath.moveTo(10, 60);
	quadPath.quadraticCurveTo(30, 20, 50, 60);
	quadPath.closePath();
	assert.equal(ctx.isPointInPath(quadPath, 30, 50), true);
	assert.equal(ctx.isPointInPath(quadPath, 30, 10), false);

	const bezierPath = new VirtualPath2D();
	bezierPath.moveTo(10, 60);
	bezierPath.bezierCurveTo(10, 20, 50, 20, 50, 60);
	bezierPath.closePath();
	assert.equal(ctx.isPointInPath(bezierPath, 30, 45), true);
	assert.equal(ctx.isPointInPath(bezierPath, 5, 45), false);
});
