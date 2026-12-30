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

test('VirtualSVGAngle rejects NaN, Infinity, and non-integer unitType values', async () => {
	const { VirtualSVGAngle } = await loadModule();
	const angle = new VirtualSVGAngle();
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, 5]) {
		assert.throws(
			() => angle.newValueSpecifiedUnits(bad, 90),
			(err) => err?.name === 'NotSupportedError',
			`expected NotSupportedError for newValueSpecifiedUnits(${bad})`,
		);
		assert.throws(
			() => angle.convertToSpecifiedUnits(bad),
			(err) => err?.name === 'NotSupportedError',
			`expected NotSupportedError for convertToSpecifiedUnits(${bad})`,
		);
	}
	angle.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_DEG, 180);
	assert.equal(angle.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(angle.valueInSpecifiedUnits, 180);
	angle.convertToSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_RAD);
	assert.equal(angle.unitType, VirtualSVGAngle.SVG_ANGLETYPE_RAD);
	assert.ok(Math.abs(angle.valueInSpecifiedUnits - Math.PI) < 1e-9);
});
