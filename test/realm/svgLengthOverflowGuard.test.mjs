import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSvg() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualSVGLength } from './src/vdom/mdnWebGlSvg.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSVGLength rejects overflowing exponent strings like 1e309px', async () => {
	const { VirtualSVGLength } = await loadSvg();
	const fromCtor = new VirtualSVGLength('1e309px');
	assert.equal(fromCtor.valueInSpecifiedUnits, 0);
	assert.equal(fromCtor.unitType, VirtualSVGLength.SVG_LENGTHTYPE_NUMBER);

	const len = new VirtualSVGLength('12px');
	assert.throws(
		() => {
			len.valueAsString = '1e309px';
		},
		{ name: 'SyntaxError' },
	);
	assert.equal(len.valueInSpecifiedUnits, 12);
	assert.equal(len.valueAsString, '12px');
});
