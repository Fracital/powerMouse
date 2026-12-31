import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualSVGTextElement,
				createSvgElementForTag,
			} from './src/vdom/mdnWebGlSvg.ts';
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

const { VirtualDocument, VirtualSVGTextElement, createSvgElementForTag } = mod;

describe('src/vdom/mdnWebGlSvg.ts VirtualSVGTextElement behavioral', () => {
	test('computes text metrics, char positions, hit testing, bbox, and rotation', () => {
		const doc = new VirtualDocument();
		const text = createSvgElementForTag(doc, 'text');
		text.textContent = 'ABCD';
		text.setAttribute('x', '10');
		text.setAttribute('y', '20');
		text.setAttribute('font-size', '10');
		text.setAttribute('rotate', '15');

		assert.equal(text.getNumberOfChars(), 4);
		assert.equal(text.getComputedTextLength(), 24);
		assert.equal(text.textLength.baseVal.value, 24);
		assert.equal(text.lengthAdjust, VirtualSVGTextElement.LENGTHADJUST_SPACING);
		text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
		assert.equal(
			text.lengthAdjust,
			VirtualSVGTextElement.LENGTHADJUST_SPACINGANDGLYPHS,
		);

		assert.equal(text.getSubStringLength(1, 2), 12);
		assert.equal(text.getSubStringLength(2, 10), 12);

		const start1 = text.getStartPositionOfChar(1);
		assert.equal(start1.x, 16);
		assert.equal(start1.y, 20);
		const end1 = text.getEndPositionOfChar(1);
		assert.equal(end1.x, 22);
		assert.equal(end1.y, 20);
		assert.equal(text.getRotationOfChar(1), 15);

		const ext = text.getExtentOfChar(0);
		assert.equal(ext.x, 10);
		assert.equal(ext.y, 12);
		assert.equal(ext.width, 6);
		assert.equal(ext.height, 10);

		assert.equal(text.getCharNumAtPosition({ x: 17, y: 15 }), 1);
		assert.equal(text.getCharNumAtPosition({ x: 200, y: 15 }), -1);

		const box = text.getBBox();
		assert.equal(box.x, 10);
		assert.equal(box.y, 12);
		assert.equal(box.width, 24);
		assert.equal(box.height, 10);

		for (const bad of [
			() => text.getSubStringLength(-1, 1),
			() => text.getSubStringLength(5, 1),
			() => text.getStartPositionOfChar(4),
			() => text.getRotationOfChar(-1),
		]) {
			assert.throws(bad, (err) => err.name === 'IndexSizeError');
		}
	});
});
