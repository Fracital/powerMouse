import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDOMMatrix, VirtualDOMMatrixReadOnly } from './src/vdom/mdnCanvasGraphics.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualDOMMatrix multiply, multiplySelf, and preMultiplySelf match exact 2D and 3D results', async () => {
	const { VirtualDOMMatrix, VirtualDOMMatrixReadOnly } =
		await loadCanvasGraphics();

	const a = new VirtualDOMMatrix([2, 0.5, -1, 3, 10, 20]);
	const b = new VirtualDOMMatrixReadOnly([1.5, -0.25, 2, 0.75, -5, 8]);
	const prod = a.multiply(b);

	assert.equal(prod.is2D, true);
	// Column-major reference for [a,b,c,d,e,f]:
	// [2*1.5 + (-1)*(-0.25), 0.5*1.5 + 3*(-0.25), 2*2 + (-1)*0.75, 0.5*2 + 3*0.75, 2*(-5) + (-1)*8 + 10, 0.5*(-5) + 3*8 + 20]
	assert.deepEqual(
		[prod.a, prod.b, prod.c, prod.d, prod.e, prod.f],
		[3.25, 0, 3.25, 3.25, -8, 41.5],
	);
	// Original matrices are untouched.
	assert.deepEqual([a.a, a.b, a.c, a.d, a.e, a.f], [2, 0.5, -1, 3, 10, 20]);
	assert.deepEqual(
		[b.a, b.b, b.c, b.d, b.e, b.f],
		[1.5, -0.25, 2, 0.75, -5, 8],
	);

	// Self-aliasing on multiplySelf and preMultiplySelf.
	const selfMul = new VirtualDOMMatrix([2, 1, 0, 3, 4, 5]);
	selfMul.multiplySelf(selfMul);
	assert.equal(selfMul.is2D, true);
	assert.deepEqual(
		[selfMul.a, selfMul.b, selfMul.c, selfMul.d, selfMul.e, selfMul.f],
		[4, 5, 0, 9, 12, 24],
	);

	const selfPre = new VirtualDOMMatrix([2, 1, 0, 3, 4, 5]);
	selfPre.preMultiplySelf(selfPre);
	assert.equal(selfPre.is2D, true);
	assert.deepEqual(
		[selfPre.a, selfPre.b, selfPre.c, selfPre.d, selfPre.e, selfPre.f],
		[4, 5, 0, 9, 12, 24],
	);

	// Plain DOMMatrixInit object fallback.
	const fromInit = a.multiply({ a: 1, b: 0, c: 0, d: 1, e: 3, f: -2 });
	assert.equal(fromInit.is2D, true);
	assert.deepEqual(
		[fromInit.a, fromInit.b, fromInit.c, fromInit.d, fromInit.e, fromInit.f],
		[2, 0.5, -1, 3, 18, 15.5],
	);

	// 3D multiplication clears is2D and matches full 4x4 product.
	const m3d = new VirtualDOMMatrix().translate(1, 2, 3);
	assert.equal(m3d.is2D, false);
	const m2d = new VirtualDOMMatrix([2, 0, 0, 3, 4, 5]);
	const mixed = m2d.multiply(m3d);
	assert.equal(mixed.is2D, false);
	assert.equal(mixed.m41, 6);
	assert.equal(mixed.m42, 11);
	assert.equal(mixed.m43, 3);

	const m2dSelf = new VirtualDOMMatrix([2, 0, 0, 3, 4, 5]);
	m2dSelf.multiplySelf(m3d);
	assert.equal(m2dSelf.is2D, false);
	assert.deepEqual(
		Array.from(m2dSelf.toFloat64Array()),
		Array.from(mixed.toFloat64Array()),
	);
});
