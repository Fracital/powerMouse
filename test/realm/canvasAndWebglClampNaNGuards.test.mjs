import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('mdnCanvasGraphics clampByte/clampUnit and mdnWebGlSvg clampByte guard NaN to 0', () => {
	const canvasSrc = fs.readFileSync('src/vdom/mdnCanvasGraphics.ts', 'utf8');
	assert.ok(
		canvasSrc.includes(
			'function clampByte(v: number): number {\n\treturn Number.isNaN(v) ? 0 : Math.max(0, Math.min(255, Math.round(v)));\n}',
		),
	);
	assert.ok(
		canvasSrc.includes(
			'function clampUnit(v: number): number {\n\treturn Number.isNaN(v) ? 0 : Math.max(0, Math.min(1, v));\n}',
		),
	);

	const webglSrc = fs.readFileSync('src/vdom/mdnWebGlSvg.ts', 'utf8');
	assert.ok(
		webglSrc.includes(
			'function clampByte(v: number): number {\n\treturn Number.isNaN(v) ? 0 : Math.max(0, Math.min(255, Math.round(v * 255)));\n}',
		),
	);

	const clampByteCanvas = (v) =>
		Number.isNaN(v) ? 0 : Math.max(0, Math.min(255, Math.round(v)));
	const clampUnit = (v) => (Number.isNaN(v) ? 0 : Math.max(0, Math.min(1, v)));
	const clampByteGl = (v) =>
		Number.isNaN(v) ? 0 : Math.max(0, Math.min(255, Math.round(v * 255)));

	assert.equal(clampByteCanvas(Number.NaN), 0);
	assert.equal(clampByteCanvas(Number.POSITIVE_INFINITY), 255);
	assert.equal(clampByteCanvas(-5), 0);
	assert.equal(clampUnit(Number.NaN), 0);
	assert.equal(clampUnit(Number.POSITIVE_INFINITY), 1);
	assert.equal(clampUnit(-0.5), 0);
	assert.equal(clampByteGl(Number.NaN), 0);
	assert.equal(clampByteGl(Number.POSITIVE_INFINITY), 255);
});
