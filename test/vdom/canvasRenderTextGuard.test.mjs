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

test('CanvasRenderingContext2D.fillText ignores non-finite coords and non-positive maxWidth', async () => {
	const mod = await loadCanvasGraphics();
	const canvas = new mod.VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#ff0000';
	ctx.fillText('HI', Number.NaN, 16);
	ctx.fillText('HI', 2, Number.POSITIVE_INFINITY);
	ctx.fillText('HI', 2, 16, Number.NaN);
	ctx.fillText('HI', 2, 16, 0);
	ctx.fillText('HI', 2, 16, -5);
	const data = ctx.getImageData(0, 0, 32, 32).data;
	assert.equal(
		data.some((v) => v !== 0),
		false,
	);
});
