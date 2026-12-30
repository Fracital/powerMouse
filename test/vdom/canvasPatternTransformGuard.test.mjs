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

test('VirtualCanvasPattern.setTransform accepts null and sample handles non-finite coords', async () => {
	const mod = await loadCanvasGraphics();
	const canvas = new mod.VirtualOffscreenCanvas(4, 4);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 4, 4);
	const pattern = ctx.createPattern(canvas, 'repeat');
	assert.ok(pattern);
	pattern.setTransform(null);
	assert.deepEqual(pattern.sample(0, 0), { r: 255, g: 0, b: 0, a: 1 });
	assert.deepEqual(pattern.sample(Number.NaN, 0), { r: 0, g: 0, b: 0, a: 0 });
	assert.deepEqual(pattern.sample(0, Number.POSITIVE_INFINITY), {
		r: 0,
		g: 0,
		b: 0,
		a: 0,
	});
});
