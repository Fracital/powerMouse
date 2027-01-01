import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDOMMatrix } from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualDOMMatrix flipX and flipY match multiply parity for 2D and 3D matrices without mutating receiver', async () => {
	const { VirtualDOMMatrix } = await loadCanvasGraphics();

	const m2d = new VirtualDOMMatrix([2, 3, 4, 5, 6, 7]);
	const fx2d = m2d.flipX();
	const fy2d = m2d.flipY();
	const refFx2d = m2d.multiply(new VirtualDOMMatrix([-1, 0, 0, 1, 0, 0]));
	const refFy2d = m2d.multiply(new VirtualDOMMatrix([1, 0, 0, -1, 0, 0]));

	assert.deepEqual([...fx2d.toFloat64Array()], [...refFx2d.toFloat64Array()]);
	assert.deepEqual([...fy2d.toFloat64Array()], [...refFy2d.toFloat64Array()]);
	assert.equal(fx2d.is2D, true);
	assert.equal(fy2d.is2D, true);
	// Receiver is untouched.
	assert.equal(m2d.a, 2);
	assert.equal(m2d.d, 5);

	const m3d = new VirtualDOMMatrix([
		1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
	]);
	const fx3d = m3d.flipX();
	const fy3d = m3d.flipY();
	const refFx3d = m3d.multiply(new VirtualDOMMatrix([-1, 0, 0, 1, 0, 0]));
	const refFy3d = m3d.multiply(new VirtualDOMMatrix([1, 0, 0, -1, 0, 0]));

	assert.deepEqual([...fx3d.toFloat64Array()], [...refFx3d.toFloat64Array()]);
	assert.deepEqual([...fy3d.toFloat64Array()], [...refFy3d.toFloat64Array()]);
	assert.equal(fx3d.is2D, false);
	assert.equal(fy3d.is2D, false);
	// Receiver is untouched.
	assert.equal(m3d.m11, 1);
	assert.equal(m3d.m22, 6);
});
