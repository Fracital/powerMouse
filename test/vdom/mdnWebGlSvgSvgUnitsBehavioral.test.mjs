import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSvgUnits() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnWebGlSvg.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualSVGLength parses units, converts values, notifies onChange, and enforces finite/unit guards', async () => {
	const { VirtualSVGLength } = await loadSvgUnits();
	const updates = [];
	const len = new VirtualSVGLength('2in', (s) => updates.push(s));

	assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_IN);
	assert.equal(len.valueInSpecifiedUnits, 2);
	assert.equal(len.value, 192);
	assert.equal(len.valueAsString, '2in');

	len.convertToSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_PX);
	assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_PX);
	assert.equal(len.valueInSpecifiedUnits, 192);
	assert.equal(len.valueAsString, '192px');

	len.newValueSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_PT, 72);
	assert.equal(len.value, 96);
	assert.deepEqual(updates, ['192px', '72pt']);

	assert.throws(() => {
		len.value = Infinity;
	}, TypeError);
	assert.throws(() => {
		len.valueInSpecifiedUnits = NaN;
	}, TypeError);
	assert.throws(
		() => {
			len.valueAsString = 'not-a-length';
		},
		(err) => err.name === 'SyntaxError',
	);
	assert.throws(
		() => len.newValueSpecifiedUnits(0, 10),
		(err) => err.name === 'NotSupportedError',
	);
	assert.throws(
		() => len.convertToSpecifiedUnits(99),
		(err) => err.name === 'NotSupportedError',
	);

	// Invalid initial strings/non-finite numbers default silently to 0.
	const fallback = new VirtualSVGLength('bad');
	assert.equal(fallback.value, 0);
	const nf = new VirtualSVGLength(NaN);
	assert.equal(nf.value, 0);
});

test('VirtualSVGAnimatedLength, VirtualSVGNumber, VirtualSVGAnimatedNumber, and VirtualSVGAnimatedString sync values', async () => {
	const {
		VirtualSVGAnimatedLength,
		VirtualSVGNumber,
		VirtualSVGAnimatedNumber,
		VirtualSVGAnimatedString,
	} = await loadSvgUnits();

	const lenUpdates = [];
	const animLen = new VirtualSVGAnimatedLength('10px', (v) =>
		lenUpdates.push(v),
	);
	assert.equal(animLen.baseVal, animLen.animVal);
	animLen.baseVal.value = 24;
	assert.deepEqual(lenUpdates, ['24px']);

	const num = new VirtualSVGNumber('3.5');
	assert.equal(num.value, 3.5);
	assert.equal(new VirtualSVGNumber('nope').value, 0);

	const numUpdates = [];
	const animNum = new VirtualSVGAnimatedNumber(Infinity, (v) =>
		numUpdates.push(v),
	);
	assert.equal(animNum.baseVal, 0);
	animNum.baseVal = 7;
	assert.equal(animNum.animVal, 7);
	animNum.baseVal = NaN;
	assert.equal(animNum.baseVal, 0);
	assert.deepEqual(numUpdates, [7, 0]);

	const strUpdates = [];
	const animStr = new VirtualSVGAnimatedString('init', (v) =>
		strUpdates.push(v),
	);
	assert.equal(animStr.baseVal, 'init');
	animStr.baseVal = 'next';
	assert.equal(animStr.animVal, 'next');
	assert.deepEqual(strUpdates, ['next']);
});
