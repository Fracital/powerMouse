import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const svgPath = `${outDir}svg-angle-validation.mjs`;

await esbuild.build({
	stdin: {
		contents:
			"export { VirtualSVGAngle, VirtualSVGLength } from './src/vdom/mdnWebGlSvg.ts';",
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: svgPath,
	logLevel: 'silent',
});

const { VirtualSVGAngle, VirtualSVGLength } = await import(
	pathToFileURL(svgPath).href
);

test('VirtualSVGAngle rejects non-finite values and coerces unitType once', () => {
	const angle = new VirtualSVGAngle();
	assert.throws(() => {
		angle.value = Number.POSITIVE_INFINITY;
	}, TypeError);
	assert.throws(() => {
		angle.value = Number.NaN;
	}, TypeError);

	let unitCoercions = 0;
	const badUnit = {
		valueOf() {
			unitCoercions++;
			return Number.NaN;
		},
	};
	assert.throws(() => angle.newValueSpecifiedUnits(badUnit, 10), {
		name: 'NotSupportedError',
	});
	assert.throws(() => angle.convertToSpecifiedUnits(badUnit), {
		name: 'NotSupportedError',
	});
	assert.equal(unitCoercions, 2);

	assert.throws(
		() =>
			angle.newValueSpecifiedUnits(
				VirtualSVGAngle.SVG_ANGLETYPE_DEG,
				Number.NaN,
			),
		TypeError,
	);
	angle.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_DEG, 90);
	angle.convertToSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_GRAD);
	assert.equal(angle.valueInSpecifiedUnits, 100);
});

test('VirtualSVGLength rejects non-finite values and coerces unitType once', () => {
	const len = new VirtualSVGLength();
	let unitCoercions = 0;
	const badUnit = {
		valueOf() {
			unitCoercions++;
			return Number.NaN;
		},
	};
	assert.throws(() => len.newValueSpecifiedUnits(badUnit, 10), {
		name: 'NotSupportedError',
	});
	assert.throws(() => len.convertToSpecifiedUnits(badUnit), {
		name: 'NotSupportedError',
	});
	assert.equal(unitCoercions, 2);
	assert.throws(
		() =>
			len.newValueSpecifiedUnits(
				VirtualSVGLength.SVG_LENGTHTYPE_PX,
				Number.POSITIVE_INFINITY,
			),
		TypeError,
	);
	len.newValueSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_IN, 1);
	len.convertToSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_PX);
	assert.equal(len.valueInSpecifiedUnits, 96);
});
