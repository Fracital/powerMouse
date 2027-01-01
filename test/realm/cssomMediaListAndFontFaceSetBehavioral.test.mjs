import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnCssomObservers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualMediaList manages mediaText, appendMedium, deleteMedium, and item bounds', async () => {
	const { VirtualMediaList } = await loadCssom();

	const ml = new VirtualMediaList('screen, print');
	assert.equal(ml.length, 2);
	assert.equal(ml.mediaText, 'screen, print');
	assert.equal(ml.item(0), 'screen');
	assert.equal(ml.item(1), 'print');
	assert.equal(ml.item(2), null);

	ml.appendMedium('all');
	assert.equal(ml.length, 3);
	ml.appendMedium('screen');
	assert.equal(ml.length, 3);

	ml.deleteMedium('print');
	assert.equal(ml.length, 2);
	assert.equal(ml.mediaText, 'screen, all');

	ml.mediaText = 'handheld';
	assert.equal(ml.length, 1);
	assert.equal(ml.item(0), 'handheld');
});

test('VirtualFontFaceSet tracks size, add/delete/clear, load status, and check()', async () => {
	const { VirtualFontFace, VirtualFontFaceSet } = await loadCssom();

	const f1 = new VirtualFontFace('Inter', 'url(/inter.woff2)', {
		weight: '400',
	});
	const f2 = new VirtualFontFace('Mono', 'url(/mono.woff2)', {
		weight: '700',
	});
	assert.equal(f1.status, 'unloaded');

	const set = new VirtualFontFaceSet();
	assert.equal(set.size, 0);
	assert.equal(set.status, 'loaded');

	set.add(f1).add(f2);
	assert.equal(set.size, 2);
	assert.equal(set.has(f1), true);
	assert.equal(set.check('16px Inter'), false);

	await f1.load();
	assert.equal(f1.status, 'loaded');
	assert.equal(set.check('16px Inter'), true);

	set.delete(f1);
	assert.equal(set.size, 1);
	assert.equal(set.has(f1), false);

	set.clear();
	assert.equal(set.size, 0);
});
