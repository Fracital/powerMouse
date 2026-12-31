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

describe('src/vdom/mdnWebGlSvg.ts circle and rect geometry behavioral', () => {
	test('VirtualSVGCircleElement computes circumference, points, hit tests, and bbox', () => {
		const doc = new VirtualDocument();
		const circle = createSvgElementForTag(doc, 'circle');
		circle.setAttribute('cx', '10');
		circle.setAttribute('cy', '20');
		circle.setAttribute('r', '5');
		circle.setAttribute('stroke-width', '2');

		const total = circle.getTotalLength();
		assert.ok(Math.abs(total - 10 * Math.PI) < 1e-6);

		const p0 = circle.getPointAtLength(0);
		assert.ok(Math.abs(p0.x - 15) < 1e-6);
		assert.ok(Math.abs(p0.y - 20) < 1e-6);

		const pHalf = circle.getPointAtLength(total / 2);
		assert.ok(Math.abs(pHalf.x - 5) < 1e-6);
		assert.ok(Math.abs(pHalf.y - 20) < 1e-6);

		assert.equal(circle.isPointInFill({ x: 10, y: 20 }), true);
		assert.equal(circle.isPointInFill({ x: 20, y: 20 }), false);
		assert.equal(circle.isPointInStroke({ x: 15.5, y: 20 }), true);
		assert.equal(circle.isPointInStroke({ x: 10, y: 20 }), false);

		const box = circle.getBBox();
		assert.equal(box.x, 5);
		assert.equal(box.y, 15);
		assert.equal(box.width, 10);
		assert.equal(box.height, 10);
	});

	test('VirtualSVGRectElement computes bbox, total length, and hit testing', () => {
		const doc = new VirtualDocument();
		const rect = createSvgElementForTag(doc, 'rect');
		rect.setAttribute('x', '2');
		rect.setAttribute('y', '4');
		rect.setAttribute('width', '10');
		rect.setAttribute('height', '6');

		const box = rect.getBBox();
		assert.equal(box.x, 2);
		assert.equal(box.y, 4);
		assert.equal(box.width, 10);
		assert.equal(box.height, 6);

		assert.ok(Math.abs(rect.getTotalLength() - 32) < 1e-6);
		assert.equal(rect.isPointInFill({ x: 5, y: 7 }), true);
		assert.equal(rect.isPointInFill({ x: 20, y: 7 }), false);

		rect.setAttribute('rx', '2');
		assert.ok(rect.getTotalLength() > 0);
	});
});
