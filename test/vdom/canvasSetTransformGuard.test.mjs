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

test('CanvasRenderingContext2D.setTransform handles null and ignores non-finite matrix objects', async () => {
	const mod = await loadCanvasGraphics();
	const canvas = new mod.VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');
	ctx.setTransform(2, 0, 0, 3, 4, 5);
	ctx.setTransform({ a: Number.NaN, b: 0, c: 0, d: 1, e: 0, f: 0 });
	let m = ctx.getTransform();
	assert.deepEqual([m.a, m.b, m.c, m.d, m.e, m.f], [2, 0, 0, 3, 4, 5]);
	ctx.setTransform(null);
	m = ctx.getTransform();
	assert.deepEqual([m.a, m.b, m.c, m.d, m.e, m.f], [1, 0, 0, 1, 0, 0]);
});
