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
			"export { VirtualSVGAngle, VirtualSVGLength, VirtualSVGTransform } from './src/vdom/mdnWebGlSvg.ts';",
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

const { VirtualSVGAngle, VirtualSVGLength, VirtualSVGTransform } = await import(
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

test('VirtualSVGTransform coerces angle and center arguments once', () => {
	const t = new VirtualSVGTransform();
	let angleCoercions = 0;
	const angle = {
		valueOf() {
			angleCoercions++;
			return 45;
		},
	};
	let cxCoercions = 0;
	const cx = {
		valueOf() {
			cxCoercions++;
			return 10;
		},
	};
	t.setRotate(angle, cx, 0);
	assert.equal(angleCoercions, 1);
	assert.equal(cxCoercions, 1);
	assert.equal(t.angle, 45);

	t.setSkewX(angle);
	assert.equal(angleCoercions, 2);
	t.setSkewY(angle);
	assert.equal(angleCoercions, 3);
});
