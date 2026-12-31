import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualSVGNumber,
					VirtualSVGAnimatedNumber,
					VirtualSVGAnimatedString,
					VirtualSVGAnimatedRect,
					VirtualSVGPreserveAspectRatio,
					VirtualSVGAnimatedPreserveAspectRatio,
				} from './src/vdom/mdnWebGlSvg.ts';
				export { VirtualDOMRect } from './src/vdom/mdnDomCore.ts';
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

test('VirtualSVGNumber and VirtualSVGAnimatedNumber coerce non-finite values and notify listeners', async () => {
	const { VirtualSVGNumber, VirtualSVGAnimatedNumber } = await loadModule();

	assert.equal(new VirtualSVGNumber().value, 0);
	assert.equal(new VirtualSVGNumber(NaN).value, 0);
	assert.equal(new VirtualSVGNumber(3.5).value, 3.5);

	const seen = [];
	const anim = new VirtualSVGAnimatedNumber(Infinity, (v) => seen.push(v));
	assert.equal(anim.baseVal, 0);
	assert.equal(anim.animVal, 0);

	anim.baseVal = 7;
	assert.equal(anim.baseVal, 7);
	assert.equal(anim.animVal, 7);

	anim.baseVal = NaN;
	assert.equal(anim.baseVal, 0);
	assert.deepEqual(seen, [7, 0]);
});

test('VirtualSVGAnimatedString, VirtualSVGAnimatedRect, and PreserveAspectRatio expose mirrored baseVal/animVal', async () => {
	const {
		VirtualSVGAnimatedString,
		VirtualSVGAnimatedRect,
		VirtualSVGPreserveAspectRatio,
		VirtualSVGAnimatedPreserveAspectRatio,
		VirtualDOMRect,
	} = await loadModule();

	const updates = [];
	const s = new VirtualSVGAnimatedString('init', (v) => updates.push(v));
	assert.equal(s.baseVal, 'init');
	assert.equal(s.animVal, 'init');
	s.baseVal = 'next';
	assert.equal(s.animVal, 'next');
	assert.deepEqual(updates, ['next']);

	const rect = new VirtualDOMRect(1, 2, 3, 4);
	const animRect = new VirtualSVGAnimatedRect(rect);
	assert.equal(animRect.baseVal, rect);
	assert.equal(animRect.animVal, rect);

	const par = new VirtualSVGPreserveAspectRatio();
	assert.equal(
		par.align,
		VirtualSVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_XMIDYMID,
	);
	assert.equal(
		par.meetOrSlice,
		VirtualSVGPreserveAspectRatio.SVG_MEETORSLICE_MEET,
	);
	const animPar = new VirtualSVGAnimatedPreserveAspectRatio(par);
	assert.equal(animPar.baseVal, par);
	assert.equal(animPar.animVal, par);
});
