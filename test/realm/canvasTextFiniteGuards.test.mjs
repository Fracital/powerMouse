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

test('fillText and strokeText ignore non-finite coordinates and non-finite or non-positive maxWidth', async () => {
	const { VirtualHTMLCanvasElement } = await loadModule();
	const canvas = new VirtualHTMLCanvasElement(40, 20);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#ff0000';
	ctx.strokeStyle = '#00ff00';

	const cases = [
		[Number.NaN, 10, undefined],
		[10, Number.POSITIVE_INFINITY, undefined],
		[10, 10, Number.NaN],
		[10, 10, Number.POSITIVE_INFINITY],
		[10, 10, 0],
		[10, 10, -5],
	];

	for (const [x, y, maxWidth] of cases) {
		ctx.fillText('HI', x, y, maxWidth);
		ctx.strokeText('HI', x, y, maxWidth);
	}

	const buf = canvas.getPixelBuffer();
	assert.ok(
		buf.every((v) => v === 0),
		'expected empty canvas for invalid text args',
	);

	// Valid call still draws pixels.
	ctx.fillText('HI', 2, 12);
	assert.ok(buf.some((v) => v !== 0));
});
