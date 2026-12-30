import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMMatrixReadOnly,
					VirtualDOMMatrix,
				} from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualDOMMatrixReadOnly flipX/flipY/skewX/skewY and toFloat64Array work accurately', async () => {
	const { VirtualDOMMatrixReadOnly, VirtualDOMMatrix } = await loadModules();

	const id = new VirtualDOMMatrixReadOnly();
	assert.equal(id.is2D, true);
	assert.equal(id.isIdentity, true);
	assert.equal(id.flipX().a, -1);
	assert.equal(id.flipY().d, -1);
	assert.ok(Math.abs(id.skewX(45).c - 1) < 1e-9);
	assert.ok(Math.abs(id.skewY(45).b - 1) < 1e-9);

	const f64 = id.toFloat64Array();
	assert.equal(f64.length, 16);
	assert.equal(f64[0], 1);
	assert.equal(f64[5], 1);

	const m = new VirtualDOMMatrix();
	m.translateSelf(5, 7);
	m.scaleSelf(2, 3);
	const pt = m.transformPoint({ x: 1, y: 1 });
	assert.equal(pt.x, 7);
	assert.equal(pt.y, 10);
});
