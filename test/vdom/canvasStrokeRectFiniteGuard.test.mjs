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

test('CanvasRenderingContext2D.strokeRect returns early on non-finite args', async () => {
	const mod = await loadCanvasGraphics();
	const canvas = new mod.VirtualOffscreenCanvas(16, 16);
	const ctx = canvas.getContext('2d');
	let strokeCalls = 0;
	const origStroke = ctx.stroke.bind(ctx);
	ctx.stroke = (path) => {
		strokeCalls++;
		return origStroke(path);
	};
	ctx.strokeRect(Number.NaN, 0, 10, 10);
	ctx.strokeRect(0, Number.POSITIVE_INFINITY, 10, 10);
	ctx.strokeRect(0, 0, Number.NaN, 10);
	ctx.strokeRect(0, 0, 10, Number.NEGATIVE_INFINITY);
	assert.equal(strokeCalls, 0);
	ctx.strokeRect(0, 0, 10, 10);
	assert.equal(strokeCalls, 1);
});
