import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualSVGAnimatedLength,
				VirtualSVGPreserveAspectRatio,
				VirtualSVGAnimatedPreserveAspectRatio,
				VirtualSVGTransform,
				VirtualSVGTransformList,
				VirtualSVGAnimatedTransformList,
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

const {
	VirtualSVGAnimatedLength,
	VirtualSVGPreserveAspectRatio,
	VirtualSVGAnimatedPreserveAspectRatio,
	VirtualSVGTransform,
	VirtualSVGTransformList,
	VirtualSVGAnimatedTransformList,
} = mod;

describe('src/vdom/mdnWebGlSvg.ts SVG animated wrappers behavioral', () => {
	test('VirtualSVGAnimatedLength aliases animVal to baseVal and invokes onChange', () => {
		const changes = [];
		const len = new VirtualSVGAnimatedLength('12px', (s) => changes.push(s));
		assert.equal(len.animVal, len.baseVal);
		assert.equal(len.baseVal.value, 12);

		len.baseVal.value = 24;
		assert.equal(len.animVal.value, 24);
		assert.ok(changes.length >= 1);
	});

	test('VirtualSVGAnimatedPreserveAspectRatio and VirtualSVGAnimatedTransformList alias animVal to baseVal', () => {
		const apar = new VirtualSVGAnimatedPreserveAspectRatio();
		assert.equal(apar.animVal, apar.baseVal);
		assert.equal(
			apar.baseVal.align,
			VirtualSVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_XMIDYMID,
		);
		assert.equal(
			apar.baseVal.meetOrSlice,
			VirtualSVGPreserveAspectRatio.SVG_MEETORSLICE_MEET,
		);

		const t = new VirtualSVGTransform();
		t.setTranslate(5, 10);
		const list = new VirtualSVGTransformList([t]);
		const alist = new VirtualSVGAnimatedTransformList(list);
		assert.equal(alist.animVal, alist.baseVal);
		assert.equal(alist.baseVal.numberOfItems, 1);
		assert.equal(alist.baseVal.toAttributeString(), 'matrix(1 0 0 1 5 10)');
	});
});
