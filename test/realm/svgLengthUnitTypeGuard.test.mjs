import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSVGLength rejects NaN, Infinity, and non-integer unitType values', async () => {
	const { VirtualSVGLength } = await loadModule();
	const len = new VirtualSVGLength();
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, 11]) {
		assert.throws(
			() => len.newValueSpecifiedUnits(bad, 10),
			(err) => err?.name === 'NotSupportedError',
			`expected NotSupportedError for newValueSpecifiedUnits(${bad})`,
		);
		assert.throws(
			() => len.convertToSpecifiedUnits(bad),
			(err) => err?.name === 'NotSupportedError',
			`expected NotSupportedError for convertToSpecifiedUnits(${bad})`,
		);
	}
	len.newValueSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_PX, 24);
	assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_PX);
	assert.equal(len.valueInSpecifiedUnits, 24);
	len.convertToSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_IN);
	assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_IN);
	assert.equal(len.valueInSpecifiedUnits, 0.25);
});
