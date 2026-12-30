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

test('Canvas2D setTransform(matrix) ignores matrices with non-finite components', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const canvas = new VirtualOffscreenCanvas(8, 8);
	const ctx = canvas.getContext('2d');
	assert.ok(ctx);

	ctx.setTransform(2, 0, 0, 3, 4, 5);
	ctx.setTransform({ a: Number.NaN, d: 1 });
	let t = ctx.getTransform();
	assert.equal(t.a, 2);
	assert.equal(t.d, 3);
	assert.equal(t.e, 4);
	assert.equal(t.f, 5);

	ctx.setTransform({ e: Number.POSITIVE_INFINITY });
	t = ctx.getTransform();
	assert.equal(t.e, 4);

	ctx.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 7, f: 8 });
	t = ctx.getTransform();
	assert.equal(t.a, 1);
	assert.equal(t.e, 7);
	assert.equal(t.f, 8);
});
