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

test('VirtualPath2D arc and ellipse ignore non-finite args before negative-radius check', async () => {
	const { VirtualPath2D } = await loadModule();
	const path = new VirtualPath2D();
	path.moveTo(0, 0);
	const before = path._subpaths.map((sp) => sp.points.length);

	for (const bad of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	]) {
		path.arc(bad, 0, 10, 0, Math.PI);
		path.arc(0, bad, 10, 0, Math.PI);
		path.arc(0, 0, bad, 0, Math.PI);
		path.arc(0, 0, 10, bad, Math.PI);
		path.arc(0, 0, 10, 0, bad);

		path.ellipse(bad, 0, 10, 5, 0, 0, Math.PI);
		path.ellipse(0, 0, bad, 5, 0, 0, Math.PI);
		path.ellipse(0, 0, 10, bad, 0, 0, Math.PI);
		path.ellipse(0, 0, 10, 5, bad, 0, Math.PI);
		path.ellipse(0, 0, 10, 5, 0, bad, Math.PI);
		path.ellipse(0, 0, 10, 5, 0, 0, bad);
	}
	assert.deepEqual(
		path._subpaths.map((sp) => sp.points.length),
		before,
	);
	assert.throws(() => path.arc(0, 0, -1, 0, Math.PI), {
		name: 'IndexSizeError',
	});
	assert.throws(() => path.ellipse(0, 0, -1, 5, 0, 0, Math.PI), {
		name: 'IndexSizeError',
	});
	assert.throws(() => path.ellipse(0, 0, 5, -1, 0, 0, Math.PI), {
		name: 'IndexSizeError',
	});

	path.arc(10, 10, 5, 0, Math.PI);
	assert.ok(path._subpaths[0].points.length > before[0]);
});
