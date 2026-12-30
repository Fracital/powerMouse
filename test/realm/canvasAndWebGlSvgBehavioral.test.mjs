import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMMatrix,
					VirtualImageData,
					VirtualCanvasPattern,
				} from './src/vdom/mdnCanvasGraphics.ts';
				export {
					VirtualSVGLength,
					VirtualSVGTransform,
					VirtualSVGSVGElement,
				} from './src/vdom/mdnWebGlSvg.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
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

test('VirtualDOMMatrix handles multiply, rotate, scale, invert, singular, and NaN matrices', async () => {
	const { VirtualDOMMatrix } = await loadModules();

	const id = new VirtualDOMMatrix();
	assert.equal(id.isIdentity, true);

	const t = id.translate(10, 20).scale(2, 3);
	const pt = t.transformPoint({ x: 5, y: 4 });
	assert.equal(pt.x, 20);
	assert.equal(pt.y, 32);

	const inv = t.inverse();
	const roundTrip = inv.transformPoint(pt);
	assert.ok(Math.abs(roundTrip.x - 5) < 1e-9);
	assert.ok(Math.abs(roundTrip.y - 4) < 1e-9);

	const rot = new VirtualDOMMatrix().rotate(90);
	const rpt = rot.transformPoint({ x: 1, y: 0 });
	assert.ok(Math.abs(rpt.x) < 1e-9);
	assert.ok(Math.abs(rpt.y - 1) < 1e-9);

	const m = new VirtualDOMMatrix([2, 0, 0, 4, 5, 6]);
	const prod = m.multiply(m.inverse());
	assert.ok(Math.abs(prod.a - 1) < 1e-9);
	assert.ok(Math.abs(prod.d - 1) < 1e-9);
	assert.ok(Math.abs(prod.e) < 1e-9);
	assert.ok(Math.abs(prod.f) < 1e-9);

	// Singular matrix inverse returns all-NaN matrix per DOMMatrix spec.
	const singular = new VirtualDOMMatrix([0, 0, 0, 0, 0, 0]).inverse();
	assert.ok(Number.isNaN(singular.a));
	assert.ok(Number.isNaN(singular.d));

	// NaN propagation stays NaN without throwing.
	const nanMat = new VirtualDOMMatrix([Number.NaN, 0, 0, 1, 0, 0]);
	assert.ok(Number.isNaN(nanMat.a));
});

test('VirtualImageData validates dimensions, byte length, overflow, and colorSpace', async () => {
	const { VirtualImageData } = await loadModules();

	const blank = new VirtualImageData(3, 2, { colorSpace: 'display-p3' });
	assert.equal(blank.width, 3);
	assert.equal(blank.height, 2);
	assert.equal(blank.data.length, 24);
	assert.equal(blank.colorSpace, 'display-p3');

	const raw = new Uint8ClampedArray(16);
	raw[0] = 255;
	const fromData = new VirtualImageData(raw, 2, 2);
	assert.equal(fromData.width, 2);
	assert.equal(fromData.height, 2);
	assert.equal(fromData.data[0], 255);

	for (const [w, h] of [
		[0, 1],
		[1, 0],
		[-2, 2],
		[Number.NaN, 2],
		[Number.POSITIVE_INFINITY, 2],
		[1e9, 1e9],
	]) {
		assert.throws(() => new VirtualImageData(w, h), RangeError);
	}

	assert.throws(() => new VirtualImageData(new Uint8ClampedArray(5), 1), {
		name: 'RangeError',
	});
	assert.throws(() => new VirtualImageData(new Uint8ClampedArray(16), 3), {
		name: 'RangeError',
	});
	assert.throws(() => new VirtualImageData(new Uint8ClampedArray(16), 2, 3), {
		name: 'RangeError',
	});
});

test('VirtualCanvasPattern respects repetition modes, setTransform, empty sources, and singular transforms', async () => {
	const { VirtualCanvasPattern } = await loadModules();

	const buf = new Uint8ClampedArray([
		255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
	]);
	const src = {
		width: 2,
		height: 2,
		getPixelBuffer: () => buf,
	};

	const rep = new VirtualCanvasPattern(src, 'repeat');
	assert.deepEqual(rep.sample(2, 0), { r: 255, g: 0, b: 0, a: 1 });
	assert.deepEqual(rep.sample(-1, 0), { r: 0, g: 255, b: 0, a: 1 });

	const noRep = new VirtualCanvasPattern(src, 'no-repeat');
	assert.deepEqual(noRep.sample(2, 0), { r: 0, g: 0, b: 0, a: 0 });
	assert.deepEqual(noRep.sample(1, 0), { r: 0, g: 255, b: 0, a: 1 });

	const repX = new VirtualCanvasPattern(src, 'repeat-x');
	assert.deepEqual(repX.sample(2, 0), { r: 255, g: 0, b: 0, a: 1 });
	assert.deepEqual(repX.sample(0, 2), { r: 0, g: 0, b: 0, a: 0 });

	rep.setTransform({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
	assert.deepEqual(rep.sample(2, 0), { r: 0, g: 255, b: 0, a: 1 });

	// Singular transform yields non-finite inverse; sample returns transparent black.
	rep.setTransform({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 });
	assert.deepEqual(rep.sample(1, 1), { r: 0, g: 0, b: 0, a: 0 });

	const empty = new VirtualCanvasPattern(
		{ width: 0, height: 0, getPixelBuffer: () => new Uint8ClampedArray(0) },
		'repeat',
	);
	assert.deepEqual(empty.sample(0, 0), { r: 0, g: 0, b: 0, a: 0 });
});

test('VirtualSVGLength, VirtualSVGTransform, and VirtualSVGSVGElement handle overflow and non-finite viewBox bounds', async () => {
	const {
		VirtualDocument,
		VirtualSVGLength,
		VirtualSVGTransform,
		VirtualSVGSVGElement,
	} = await loadModules();

	const len = new VirtualSVGLength();
	len.valueAsString = '24px';
	assert.equal(len.value, 24);
	assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_PX);

	// Overflow string is rejected with SyntaxError and leaves value unchanged.
	assert.throws(
		() => {
			len.valueAsString = '1e400px';
		},
		{ name: 'SyntaxError' },
	);
	assert.equal(len.value, 24);

	const tr = new VirtualSVGTransform();
	tr.setRotate(90, 0, 0);
	assert.ok(Math.abs(tr.matrix.a) < 1e-9);
	assert.ok(Math.abs(tr.matrix.b - 1) < 1e-9);

	tr.setRotate(Number.NaN, 0, 0);
	assert.ok(Number.isFinite(tr.matrix.a));
	tr.setSkewX(Number.POSITIVE_INFINITY);
	assert.ok(Number.isFinite(tr.matrix.c));
	tr.setSkewY(Number.NEGATIVE_INFINITY);
	assert.ok(Number.isFinite(tr.matrix.b));

	const doc = new VirtualDocument();
	const svg = new VirtualSVGSVGElement(doc);
	svg.setAttribute('width', '200');
	svg.setAttribute('height', '100');
	svg.setAttribute('viewBox', '0 0 100 50');
	const m = svg._getViewBoxTransformMatrix();
	assert.equal(m.a, 2);
	assert.equal(m.d, 2);

	svg.setAttribute('viewBox', '0 0 0 0');
	const zeroVb = svg._getViewBoxTransformMatrix();
	assert.ok(Number.isFinite(zeroVb.a));
	assert.ok(Number.isFinite(zeroVb.d));
});
