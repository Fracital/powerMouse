import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSVGTransformList and VirtualSVGPointList validate NaN and non-integer indices', async () => {
	const { VirtualSVGTransformList, VirtualSVGTransform, VirtualSVGPointList } =
		await loadModule();

	const tList = new VirtualSVGTransformList();
	const t1 = new VirtualSVGTransform();
	const t2 = new VirtualSVGTransform();
	tList.appendItem(t1);
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0.5, -1, 5]) {
		assert.throws(
			() => tList.getItem(bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for transform.getItem(${bad})`,
		);
		assert.throws(
			() => tList.replaceItem(t2, bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for transform.replaceItem(${bad})`,
		);
		assert.throws(
			() => tList.removeItem(bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for transform.removeItem(${bad})`,
		);
	}
	assert.equal(tList.insertItemBefore(t2, Number.NaN), t2);
	assert.equal(tList.getItem(0), t2);

	const pList = new VirtualSVGPointList();
	const p1 = { x: 1, y: 2 };
	const p2 = { x: 3, y: 4 };
	pList.appendItem(p1);
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0.5, -1, 5]) {
		assert.throws(
			() => pList.getItem(bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for point.getItem(${bad})`,
		);
		assert.throws(
			() => pList.replaceItem(p2, bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for point.replaceItem(${bad})`,
		);
		assert.throws(
			() => pList.removeItem(bad),
			(err) => err?.name === 'IndexSizeError',
			`expected IndexSizeError for point.removeItem(${bad})`,
		);
	}
	assert.equal(pList.insertItemBefore(p2, Number.NaN), p2);
	assert.equal(pList.getItem(0), p2);
});
