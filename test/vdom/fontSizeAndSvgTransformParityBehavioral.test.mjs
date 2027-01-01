import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas } from './src/vdom/mdnCanvasGraphics.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualSVGGraphicsElement } from './src/vdom/mdnWebGlSvg.ts';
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

test('parseFontSize cache preserves exact measureText widths across px, pt, em, rem, and fallback', async () => {
	const { VirtualOffscreenCanvas } = await loadModules();
	const c = new VirtualOffscreenCanvas(64, 32);
	const ctx = c.getContext('2d');

	ctx.font = '12px sans-serif';
	const w12a = ctx.measureText('hello').width;
	const w12b = ctx.measureText('hello').width;
	assert.equal(w12a, w12b);

	ctx.font = '12pt serif';
	const wPt = ctx.measureText('hello').width;
	ctx.font = '16px serif';
	const w16 = ctx.measureText('hello').width;
	assert.equal(wPt, w16);

	ctx.font = '2em monospace';
	const w2em = ctx.measureText('hello').width;
	ctx.font = '2rem monospace';
	const w2rem = ctx.measureText('hello').width;
	assert.equal(w2em, w2rem);
	assert.ok(w2em > w16);

	ctx.font = 'invalid-font';
	const wFallback = ctx.measureText('hello').width;
	ctx.font = '10px sans-serif';
	assert.equal(wFallback, ctx.measureText('hello').width);
});

test('readSvgNumbers zero-slice accumulator preserves exact SVG transform matrices', async () => {
	const { VirtualDocument, VirtualSVGGraphicsElement } = await loadModules();
	const doc = new VirtualDocument();
	const g = new VirtualSVGGraphicsElement(doc, 200, 'g');
	g.setAttribute(
		'transform',
		'translate(10.5, -20.25) scale(+2, .5) rotate(1.5e1) matrix(1, 0, 0, 1, 1234567890123456.5, -0.125)',
	);
	const items = g.transform.baseVal;
	assert.equal(items.numberOfItems, 4);
	assert.equal(items.getItem(0).matrix.e, 10.5);
	assert.equal(items.getItem(0).matrix.f, -20.25);
	assert.equal(items.getItem(1).matrix.a, 2);
	assert.equal(items.getItem(1).matrix.d, 0.5);
	assert.equal(items.getItem(2).angle, 15);
	assert.equal(items.getItem(3).matrix.e, Number('1234567890123456.5'));
	assert.equal(items.getItem(3).matrix.f, -0.125);
});
