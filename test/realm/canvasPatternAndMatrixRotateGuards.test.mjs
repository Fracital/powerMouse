import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnCanvasGraphics.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCanvasPattern.sample returns transparent black when transform is singular', async () => {
	const { VirtualCanvasPattern } = await loadModule();
	const source = {
		width: 2,
		height: 2,
		getPixelBuffer: () =>
			new Uint8ClampedArray([
				255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
			]),
	};
	for (const repetition of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		const pattern = new VirtualCanvasPattern(source, repetition);
		pattern.setTransform({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 });
		const px = pattern.sample(0, 0);
		assert.deepEqual(px, { r: 0, g: 0, b: 0, a: 0 });
	}
});

test('VirtualDOMMatrix.rotate preserves NaN instead of coercing to 0', async () => {
	const { VirtualDOMMatrix } = await loadModule();

	const m1 = new VirtualDOMMatrix().rotate(Number.NaN);
	assert.ok(Number.isNaN(m1.a));
	assert.ok(Number.isNaN(m1.b));

	const m2 = new VirtualDOMMatrix().rotate(0, Number.NaN, 0);
	assert.ok(Number.isNaN(m2.m11));
	assert.ok(Number.isNaN(m2.m33));

	const m3 = new VirtualDOMMatrix().rotate(Number.NaN, 0, 0);
	assert.ok(Number.isNaN(m3.m22));
	assert.ok(Number.isNaN(m3.m33));

	// undefined arguments still default to 0 (identity)
	const id = new VirtualDOMMatrix().rotate();
	assert.equal(id.isIdentity, true);
});
