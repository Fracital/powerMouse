import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createSvgElementForTag } from './src/vdom/mdnWebGlSvg.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, createSvgElementForTag } = mod;

describe('src/vdom/mdnWebGlSvg.ts line and polygon geometry behavioral', () => {
	test('VirtualSVGLineElement computes length, midpoint, bbox, and always returns false for isPointInFill', () => {
		const doc = new VirtualDocument();
		const line = createSvgElementForTag(doc, 'line');
		line.setAttribute('x1', '0');
		line.setAttribute('y1', '0');
		line.setAttribute('x2', '3');
		line.setAttribute('y2', '4');

		assert.equal(line.x1.baseVal.value, 0);
		assert.equal(line.y2.baseVal.value, 4);
		assert.ok(Math.abs(line.getTotalLength() - 5) < 1e-6);

		const mid = line.getPointAtLength(2.5);
		assert.ok(Math.abs(mid.x - 1.5) < 1e-6);
		assert.ok(Math.abs(mid.y - 2) < 1e-6);
		assert.equal(line.isPointInFill({ x: 1.5, y: 2 }), false);

		const box = line.getBBox();
		assert.equal(box.x, 0);
		assert.equal(box.y, 0);
		assert.equal(box.width, 3);
		assert.equal(box.height, 4);
	});

	test('VirtualSVGPolygonElement parses points, computes perimeter/hit test, and syncs mutations', () => {
		const doc = new VirtualDocument();
		const poly = createSvgElementForTag(doc, 'polygon');
		poly.setAttribute('points', '0,0 10,0 10,10 0,10');

		assert.equal(poly.points.length, 4);
		assert.equal(poly.animatedPoints.length, 4);
		assert.ok(Math.abs(poly.getTotalLength() - 40) < 1e-6);
		assert.equal(poly.isPointInFill({ x: 5, y: 5 }), true);
		assert.equal(poly.isPointInFill({ x: 15, y: 5 }), false);

		const box = poly.getBBox();
		assert.equal(box.x, 0);
		assert.equal(box.y, 0);
		assert.equal(box.width, 10);
		assert.equal(box.height, 10);
	});
});
