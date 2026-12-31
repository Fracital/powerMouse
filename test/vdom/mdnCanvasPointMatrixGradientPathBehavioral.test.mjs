import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMPoint,
					VirtualDOMPointReadOnly,
					VirtualDOMMatrix,
					VirtualDOMMatrixReadOnly,
					VirtualImageData,
					VirtualCanvasGradient,
					VirtualPath2D,
				} from './src/vdom/mdnCanvasGraphics.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualDOMPoint handles defaults, fromPoint, matrixTransform, and toJSON', async () => {
	const { VirtualDOMPoint, VirtualDOMPointReadOnly, VirtualDOMMatrix } =
		await loadCanvasGraphics();

	const p0 = new VirtualDOMPoint();
	assert.deepEqual(p0.toJSON(), { x: 0, y: 0, z: 0, w: 1 });

	const p1 = VirtualDOMPointReadOnly.fromPoint({ x: 3, y: 4 });
	assert.equal(p1.x, 3);
	assert.equal(p1.y, 4);
	assert.equal(p1.z, 0);
	assert.equal(p1.w, 1);

	const m = new VirtualDOMMatrix().translate(10, 20).scale(2, 3);
	const transformed = p1.matrixTransform(m);
	assert.equal(transformed.x, 16);
	assert.equal(transformed.y, 32);
});

test('VirtualDOMMatrix handles transforms, inverse, singular NaN, and CSS string parsing', async () => {
	const { VirtualDOMMatrix } = await loadCanvasGraphics();

	const id = new VirtualDOMMatrix();
	assert.equal(id.isIdentity, true);
	assert.equal(id.is2D, true);

	const m = new VirtualDOMMatrix().translate(5, -3).scale(2, 4);
	assert.equal(m.isIdentity, false);
	const prod = m.multiply(m.inverse());
	assert.ok(Math.abs(prod.a - 1) < 1e-9);
	assert.ok(Math.abs(prod.d - 1) < 1e-9);
	assert.ok(Math.abs(prod.e) < 1e-9);
	assert.ok(Math.abs(prod.f) < 1e-9);

	// Singular matrix inverse produces NaN entries.
	const singular = new VirtualDOMMatrix([0, 0, 0, 0, 0, 0]).inverse();
	assert.equal(Number.isNaN(singular.a), true);
	assert.equal(Number.isNaN(singular.d), true);

	// CSS transform string parsing.
	assert.equal(new VirtualDOMMatrix('none').isIdentity, true);
	assert.equal(new VirtualDOMMatrix('').isIdentity, true);

	const parsed = new VirtualDOMMatrix('matrix(2, 0, 0, 3, 10, 20)');
	assert.equal(parsed.a, 2);
	assert.equal(parsed.d, 3);
	assert.equal(parsed.e, 10);
	assert.equal(parsed.f, 20);

	const rotated = new VirtualDOMMatrix('rotate(90deg)');
	assert.ok(Math.abs(rotated.a) < 1e-9);
	assert.ok(Math.abs(rotated.b - 1) < 1e-9);

	const translated = new VirtualDOMMatrix('translate(7px, 8px)');
	assert.equal(translated.e, 7);
	assert.equal(translated.f, 8);

	const scaled = new VirtualDOMMatrix('scale(2, 5)');
	assert.equal(scaled.a, 2);
	assert.equal(scaled.d, 5);

	assert.throws(
		() => new VirtualDOMMatrix('not-a-transform('),
		(err) => err.name === 'SyntaxError',
	);
	assert.throws(() => new VirtualDOMMatrix([1, 2, 3]), TypeError);
});

test('VirtualImageData validates dimensions and buffer lengths', async () => {
	const { VirtualImageData } = await loadCanvasGraphics();

	const img = new VirtualImageData(4, 2);
	assert.equal(img.width, 4);
	assert.equal(img.height, 2);
	assert.equal(img.data.length, 32);

	const raw = new Uint8ClampedArray(16);
	const fromData = new VirtualImageData(raw, 2, 2);
	assert.equal(fromData.width, 2);
	assert.equal(fromData.height, 2);

	assert.throws(() => new VirtualImageData(0, 4), RangeError);
	assert.throws(() => new VirtualImageData(4, 0), RangeError);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(12), 2, 2),
		RangeError,
	);
});

test('VirtualCanvasGradient.addColorStop validates offset bounds and finiteness', async () => {
	const { VirtualCanvasGradient } = await loadCanvasGraphics();

	const grad = new VirtualCanvasGradient('linear', [0, 0, 100, 0]);
	grad.addColorStop(0, '#000000');
	grad.addColorStop(0.5, '#ff0000');
	grad.addColorStop(1, '#ffffff');
	const start = grad.sample(0, 0);
	const mid = grad.sample(50, 0);
	const end = grad.sample(100, 0);
	assert.deepEqual([start.r, start.g, start.b], [0, 0, 0]);
	assert.deepEqual([mid.r, mid.g, mid.b], [255, 0, 0]);
	assert.deepEqual([end.r, end.g, end.b], [255, 255, 255]);

	assert.throws(
		() => grad.addColorStop(-0.1, 'blue'),
		(err) => err.name === 'IndexSizeError',
	);
	assert.throws(
		() => grad.addColorStop(1.1, 'blue'),
		(err) => err.name === 'IndexSizeError',
	);
	assert.throws(() => grad.addColorStop(Number.NaN, 'blue'), TypeError);
	assert.throws(
		() => grad.addColorStop(Number.POSITIVE_INFINITY, 'blue'),
		TypeError,
	);
});

test('VirtualPath2D parses SVG path data and clones independently', async () => {
	const { VirtualPath2D, VirtualDOMMatrix } = await loadCanvasGraphics();

	const p = new VirtualPath2D('M 0 0 L 10 0 L 10 10 Z');
	const origSubs = p.getSubpaths();
	assert.equal(origSubs[0].closed, true);
	assert.ok(origSubs[0].points.length >= 3);
	const baseCount = origSubs.length;

	const clone = new VirtualPath2D(p);
	clone.moveTo(50, 50);
	clone.lineTo(60, 60);
	assert.equal(p.getSubpaths().length, baseCount);
	assert.ok(clone.getSubpaths().length > baseCount);

	const target = new VirtualPath2D();
	target.addPath(p, new VirtualDOMMatrix().translate(5, 5));
	const added = target.getSubpaths();
	assert.equal(added.length, baseCount);
	assert.equal(added[0].points[0].x, 5);
	assert.equal(added[0].points[0].y, 5);
});
