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

test('VirtualCanvasRenderingContext2D tracks translate, scale, rotate, setTransform, and resetTransform', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');

	ctx.translate(5, 10);
	ctx.scale(2, 3);
	let m = ctx.getTransform();
	assert.equal(m.a, 2);
	assert.equal(m.d, 3);
	assert.equal(m.e, 5);
	assert.equal(m.f, 10);

	// Non-finite transform arguments are ignored.
	ctx.translate(NaN, 5);
	m = ctx.getTransform();
	assert.equal(m.e, 5);
	assert.equal(m.f, 10);

	ctx.setTransform(1, 0, 0, 1, 7, 8);
	m = ctx.getTransform();
	assert.equal(m.a, 1);
	assert.equal(m.e, 7);
	assert.equal(m.f, 8);

	ctx.resetTransform();
	m = ctx.getTransform();
	assert.equal(m.isIdentity, true);

	ctx.rotate(Math.PI / 2);
	m = ctx.getTransform();
	assert.ok(Math.abs(m.a) < 1e-9);
	assert.ok(Math.abs(m.b - 1) < 1e-9);
});

test('VirtualCanvasRenderingContext2D draws translated rect and measures text', async () => {
	const { VirtualOffscreenCanvas } = await loadCanvasGraphics();
	const canvas = new VirtualOffscreenCanvas(16, 16);
	const ctx = canvas.getContext('2d');

	ctx.translate(4, 4);
	ctx.fillStyle = '#0000ff';
	ctx.fillRect(0, 0, 4, 4);

	assert.deepEqual([...ctx.getImageData(5, 5, 1, 1).data], [0, 0, 255, 255]);
	assert.deepEqual([...ctx.getImageData(1, 1, 1, 1).data], [0, 0, 0, 0]);

	const metrics = ctx.measureText('hello');
	assert.ok(metrics.width > 0);
});
