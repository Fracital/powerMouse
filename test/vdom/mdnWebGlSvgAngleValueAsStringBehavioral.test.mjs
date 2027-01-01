import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSvg() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualSVGAngle } from './src/vdom/mdnWebGlSvg';`,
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

test('VirtualSVGAngle.valueAsString parses valid units and rejects invalid strings with SyntaxError', async () => {
	const { VirtualSVGAngle } = await loadSvg();
	const a = new VirtualSVGAngle();

	a.valueAsString = '180deg';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(a.valueInSpecifiedUnits, 180);
	assert.equal(a.value, 180);
	assert.equal(a.valueAsString, '180deg');

	a.valueAsString = '3.141592653589793rad';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_RAD);
	assert.ok(Math.abs(a.value - 180) < 1e-9);

	a.valueAsString = '200grad';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_GRAD);
	assert.equal(a.value, 180);

	a.valueAsString = '0.5turn';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(a.valueInSpecifiedUnits, 180);
	assert.equal(a.value, 180);

	a.valueAsString = '45';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_UNSPECIFIED);
	assert.equal(a.valueInSpecifiedUnits, 45);
	assert.equal(a.value, 45);
	assert.equal(a.valueAsString, '45');

	a.valueAsString = '  -90 DEG  ';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(a.value, -90);

	a.valueAsString = '1.5e2deg';
	assert.equal(a.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(a.value, 150);

	for (const bad of [
		'',
		'   ',
		'abc',
		'90px',
		'1e309deg',
		'12deg extra',
		'NaN',
	]) {
		assert.throws(
			() => {
				a.valueAsString = bad;
			},
			(err) => err && err.name === 'SyntaxError',
			`expected SyntaxError for ${JSON.stringify(bad)}`,
		);
	}
});
