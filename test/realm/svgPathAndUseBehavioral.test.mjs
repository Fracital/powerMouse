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

describe('src/vdom/mdnWebGlSvg.ts path and use elements behavioral', () => {
	test('VirtualSVGPathElement computes total length, points, fill hit test, and bbox', () => {
		const doc = new VirtualDocument();
		const path = createSvgElementForTag(doc, 'path');
		assert.equal(path.getTotalLength(), 0);

		path.setAttribute('d', 'M 0 0 H 10 V 10 H 0 Z');
		assert.ok(Math.abs(path.getTotalLength() - 40) < 1e-6);

		const p = path.getPointAtLength(10);
		assert.ok(Math.abs(p.x - 10) < 1e-6);
		assert.ok(Math.abs(p.y - 0) < 1e-6);
		assert.equal(path.isPointInFill({ x: 5, y: 5 }), true);
		assert.equal(path.isPointInFill({ x: 20, y: 5 }), false);

		const box = path.getBBox();
		assert.equal(box.x, 0);
		assert.equal(box.y, 0);
		assert.equal(box.width, 10);
		assert.equal(box.height, 10);
	});

	test('VirtualSVGUseElement resolves href/xlink:href and offsets referenced bbox', () => {
		const doc = new VirtualDocument();
		const svg = createSvgElementForTag(doc, 'svg');
		const defs = createSvgElementForTag(doc, 'defs');
		const rect = createSvgElementForTag(doc, 'rect');
		rect.id = 'box';
		rect.setAttribute('x', '2');
		rect.setAttribute('y', '3');
		rect.setAttribute('width', '8');
		rect.setAttribute('height', '6');
		defs.appendChild(rect);
		svg.appendChild(defs);

		const use = createSvgElementForTag(doc, 'use');
		use.setAttribute('xlink:href', '#box');
		use.setAttribute('x', '10');
		use.setAttribute('y', '20');
		svg.appendChild(use);

		assert.equal(use.href.baseVal, '#box');
		const resolved = use.getBBox();
		assert.equal(resolved.x, 12);
		assert.equal(resolved.y, 23);
		assert.equal(resolved.width, 8);
		assert.equal(resolved.height, 6);

		use.href.baseVal = '#missing';
		use.setAttribute('width', '5');
		use.setAttribute('height', '7');
		assert.equal(use.getAttribute('href'), '#missing');
		const fallback = use.getBBox();
		assert.equal(fallback.x, 10);
		assert.equal(fallback.y, 20);
		assert.equal(fallback.width, 5);
		assert.equal(fallback.height, 7);
	});
});
