import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDOMRectReadOnly, VirtualDOMRect } from './src/vdom/mdnDomCore.ts';
				export {
					VirtualDOMPointReadOnly,
					VirtualDOMPoint,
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

test('VirtualDOMPoint and VirtualDOMRect handle mutation, fromPoint, and JSON round-trip', async () => {
	const { VirtualDOMPointReadOnly, VirtualDOMPoint, VirtualDOMRect } =
		await loadModules();

	const p0 = new VirtualDOMPointReadOnly(1, 2, 3, 4);
	assert.deepEqual(p0.toJSON(), { x: 1, y: 2, z: 3, w: 4 });

	const p1 = VirtualDOMPoint.fromPoint({ x: 10, y: 20 });
	p1.x = 30;
	p1.y = 40;
	assert.equal(p1.x, 30);
	assert.equal(p1.y, 40);
	assert.equal(p1.w, 1);

	const r = new VirtualDOMRect(2, 3, 4, 5);
	r.width = 10;
	assert.equal(r.right, 12);
	assert.equal(r.bottom, 8);
});
