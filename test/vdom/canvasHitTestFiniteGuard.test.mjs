import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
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

test('isPointInPath and isPointInStroke return false for non-finite coordinates', async () => {
	const mod = await loadCanvasGraphics();
	const canvas = new mod.VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');
	ctx.beginPath();
	ctx.rect(0, 0, 20, 20);
	assert.equal(ctx.isPointInPath(10, 10), true);
	assert.equal(ctx.isPointInPath(Number.NaN, 10), false);
	assert.equal(ctx.isPointInPath(10, Number.POSITIVE_INFINITY), false);
	assert.equal(ctx.isPointInStroke(Number.NaN, 0), false);
	assert.equal(ctx.isPointInStroke(0, Number.NEGATIVE_INFINITY), false);
});
