import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMPointReadOnly,
					VirtualDOMPoint,
					VirtualDOMMatrix,
				} from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualDOMPointReadOnly and VirtualDOMPoint handle defaults, setters, fromPoint, and toJSON', async () => {
	const { VirtualDOMPointReadOnly, VirtualDOMPoint } = await loadModule();

	const ro = VirtualDOMPointReadOnly.fromPoint({ x: 3, y: 4 });
	assert.deepEqual(ro.toJSON(), { x: 3, y: 4, z: 0, w: 1 });

	const pt = new VirtualDOMPoint();
	assert.deepEqual(pt.toJSON(), { x: 0, y: 0, z: 0, w: 1 });
	pt.x = '5';
	pt.y = 6;
	pt.z = -1;
	pt.w = 2;
	assert.deepEqual(pt.toJSON(), { x: 5, y: 6, z: -1, w: 2 });

	const copy = VirtualDOMPoint.fromPoint({ x: 1, z: 2 });
	assert.deepEqual(copy.toJSON(), { x: 1, y: 0, z: 2, w: 1 });
});

test('VirtualDOMPoint.matrixTransform applies VirtualDOMMatrix translate, scale, and inverse', async () => {
	const { VirtualDOMPoint, VirtualDOMMatrix } = await loadModule();

	const m = new VirtualDOMMatrix();
	assert.equal(m.isIdentity, true);
	m.translateSelf(10, 20);
	m.scaleSelf(2, 3);
	assert.equal(m.isIdentity, false);

	const transformed = new VirtualDOMPoint(3, 4).matrixTransform(m);
	assert.deepEqual(transformed.toJSON(), { x: 16, y: 32, z: 0, w: 1 });

	const back = transformed.matrixTransform(m.inverse());
	assert.equal(Math.round(back.x), 3);
	assert.equal(Math.round(back.y), 4);
});
