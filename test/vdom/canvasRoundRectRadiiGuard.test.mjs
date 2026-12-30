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

test('VirtualPath2D.roundRect handles null and non-finite radii without NaN points', async () => {
	const mod = await loadCanvasGraphics();
	const path = new mod.VirtualPath2D();
	path.roundRect(0, 0, 20, 20, [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		null,
		{ x: Number.NaN, y: Number.POSITIVE_INFINITY },
	]);
	assert.ok(path._subpaths.length > 0);
	for (const sp of path._subpaths) {
		for (const pt of sp.points) {
			assert.equal(Number.isFinite(pt.x), true);
			assert.equal(Number.isFinite(pt.y), true);
		}
	}
});
