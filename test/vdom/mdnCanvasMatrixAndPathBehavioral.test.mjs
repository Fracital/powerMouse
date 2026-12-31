import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnCanvasGraphics.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualDOMPoint and VirtualDOMMatrix support 2D transforms, inversion, and point mapping', async () => {
	const { VirtualDOMPoint, VirtualDOMMatrix } = await loadCanvasGraphics();

	const pt = new VirtualDOMPoint(3, 4);
	assert.equal(pt.x, 3);
	assert.equal(pt.y, 4);
	assert.equal(pt.w, 1);

	const m = new VirtualDOMMatrix();
	assert.equal(m.is2D, true);
	assert.equal(m.isIdentity, true);

	m.translateSelf(10, 20).scaleSelf(2, 3);
	assert.equal(m.isIdentity, false);
	const out = m.transformPoint(pt);
	assert.equal(out.x, 16);
	assert.equal(out.y, 32);

	const inv = m.inverse();
	const back = inv.transformPoint(out);
	assert.ok(Math.abs(back.x - 3) < 1e-9);
	assert.ok(Math.abs(back.y - 4) < 1e-9);

	const arr = m.toFloat64Array();
	assert.equal(arr.length, 16);
	assert.equal(arr[0], 2);
	assert.equal(arr[5], 3);
	assert.equal(arr[12], 10);
	assert.equal(arr[13], 20);
});

test('VirtualPath2D records drawing commands and merges paths with addPath', async () => {
	const { VirtualPath2D, VirtualDOMMatrix } = await loadCanvasGraphics();

	const p1 = new VirtualPath2D();
	p1.moveTo(0, 0);
	p1.lineTo(10, 0);
	p1.rect(0, 0, 5, 5);
	p1.closePath();

	const p2 = new VirtualPath2D(p1);
	const before = p2.getSubpaths().length;
	assert.equal(before, 4);

	p2.addPath(p1, new VirtualDOMMatrix().translateSelf(2, 3));
	assert.equal(p2.getSubpaths().length, 8);

	// Non-finite coordinates are ignored safely.
	const lastIdx = p2.getSubpaths().length - 1;
	const ptsBefore = p2.getSubpaths()[lastIdx].points.length;
	p2.lineTo(NaN, Infinity);
	assert.equal(p2.getSubpaths()[lastIdx].points.length, ptsBefore);
});
