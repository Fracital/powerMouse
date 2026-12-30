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

test('VirtualPath2D.arcTo ignores non-finite args and rejects negative radius', async () => {
	const { VirtualPath2D } = await loadModule();
	const path = new VirtualPath2D();
	path.moveTo(10, 10);
	const before = path._subpaths.map((sp) => sp.points.length);

	for (const bad of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	]) {
		path.arcTo(bad, 10, 50, 50, 10);
		path.arcTo(10, bad, 50, 50, 10);
		path.arcTo(10, 10, bad, 50, 10);
		path.arcTo(10, 10, 50, bad, 10);
		path.arcTo(10, 10, 50, 50, bad);
	}
	assert.deepEqual(
		path._subpaths.map((sp) => sp.points.length),
		before,
	);
	assert.throws(() => path.arcTo(20, 10, 50, 50, -5), {
		name: 'IndexSizeError',
	});

	// Valid finite arcTo still adds points.
	path.arcTo(40, 10, 40, 40, 10);
	assert.ok(path._subpaths[0].points.length > before[0]);
});
