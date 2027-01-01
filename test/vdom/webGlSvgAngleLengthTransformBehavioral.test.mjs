import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadSvg() {
	const entry = path.resolve('src/vdom/mdnWebGlSvg.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualSVGAngle, VirtualSVGLength, VirtualSVGTransform, VirtualSVGTransformList } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const approx = (actual, expected, eps = 1e-6) => {
	assert.ok(
		Math.abs(actual - expected) <= eps,
		`expected ${actual} ~= ${expected} (eps=${eps})`,
	);
};

describe('src/vdom/mdnWebGlSvg.ts SVGAngle, SVGLength, SVGTransform, and SVGTransformList', () => {
	it('converts SVGAngle between deg, rad, and grad and rejects invalid units/values', async () => {
		const { VirtualSVGAngle } = await loadSvg();
		const angle = new VirtualSVGAngle();

		angle.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_DEG, 180);
		approx(angle.value, 180);
		assert.equal(angle.valueAsString, '180deg');

		angle.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_RAD, Math.PI);
		approx(angle.value, 180);
		angle.value = 90;
		approx(angle.valueInSpecifiedUnits, Math.PI / 2);

		angle.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_GRAD, 200);
		approx(angle.value, 180);
		assert.equal(angle.valueAsString, '200grad');
		angle.value = 90;
		approx(angle.valueInSpecifiedUnits, 100);

		assert.throws(() => {
			angle.value = Number.NaN;
		}, TypeError);
		assert.throws(() => angle.newValueSpecifiedUnits(99, 10));
	});

	it('converts SVGLength physical units (in, pt, pc, cm, mm) to 96px/in', async () => {
		const { VirtualSVGLength } = await loadSvg();

		approx(new VirtualSVGLength('1in').value, 96);
		approx(new VirtualSVGLength('72pt').value, 96);
		approx(new VirtualSVGLength('6pc').value, 96);
		approx(new VirtualSVGLength('2.54cm').value, 96);
		approx(new VirtualSVGLength('25.4mm').value, 96);
		approx(new VirtualSVGLength('12px').value, 12);
	});

	it('builds SVGTransform matrices and consolidates SVGTransformList items', async () => {
		const { VirtualSVGTransform, VirtualSVGTransformList } = await loadSvg();

		const tr = new VirtualSVGTransform();
		tr.setTranslate(10, 20);
		assert.equal(tr.type, VirtualSVGTransform.SVG_TRANSFORM_TRANSLATE);
		assert.equal(tr.matrix.e, 10);
		assert.equal(tr.matrix.f, 20);

		const sc = new VirtualSVGTransform();
		sc.setScale(2, 3);
		assert.equal(sc.type, VirtualSVGTransform.SVG_TRANSFORM_SCALE);
		assert.equal(sc.matrix.a, 2);
		assert.equal(sc.matrix.d, 3);

		const rot = new VirtualSVGTransform();
		rot.setRotate(90, 10, 0);
		assert.equal(rot.type, VirtualSVGTransform.SVG_TRANSFORM_ROTATE);
		assert.equal(rot.angle, 90);
		approx(rot.matrix.a, 0);
		approx(rot.matrix.b, 1);
		approx(rot.matrix.e, 10);
		approx(rot.matrix.f, -10);

		const list = new VirtualSVGTransformList();
		assert.equal(list.consolidate(), null);
		list.appendItem(tr);
		list.appendItem(sc);
		assert.equal(list.numberOfItems, 2);
		assert.equal(list.getItem(0), tr);
		assert.throws(() => list.getItem(5));

		const merged = list.consolidate();
		assert.ok(merged);
		assert.equal(list.numberOfItems, 1);
		assert.equal(merged.type, VirtualSVGTransform.SVG_TRANSFORM_MATRIX);
		assert.equal(merged.matrix.a, 2);
		assert.equal(merged.matrix.d, 3);
		assert.equal(merged.matrix.e, 10);
		assert.equal(merged.matrix.f, 20);
	});
});
