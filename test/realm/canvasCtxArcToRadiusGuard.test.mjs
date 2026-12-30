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

test('Canvas2D ctx.arcTo rejects negative radius even under zero scale and ignores non-finite args', async () => {
	const { VirtualCanvasRenderingContext2D } = await loadModule();
	const ctx = new VirtualCanvasRenderingContext2D({ width: 100, height: 100 });
	ctx.scale(0, 0);
	ctx.beginPath();
	assert.throws(() => ctx.arcTo(10, 10, 20, 20, -5), RangeError);
	assert.doesNotThrow(() => ctx.arcTo(Number.NaN, 10, 20, 20, -5));
	assert.doesNotThrow(() =>
		ctx.arcTo(10, 10, 20, 20, Number.NEGATIVE_INFINITY),
	);
});
