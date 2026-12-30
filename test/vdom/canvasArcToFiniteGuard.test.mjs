import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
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

test('VirtualPath2D.arcTo ignores non-finite arguments without polluting path', async () => {
	const mod = await loadCanvasGraphics();
	const path = new mod.VirtualPath2D();
	path.moveTo(0, 0);
	path.arcTo(Number.NaN, 10, 20, 20, 5);
	path.arcTo(10, 10, 20, 20, Number.POSITIVE_INFINITY);
	assert.equal(path._subpaths.length, 1);
	assert.deepEqual(path._subpaths[0].points, [{ x: 0, y: 0 }]);
});
