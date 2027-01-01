import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualHeaders, VirtualURLSearchParams, and VirtualFormData handle case-insensitive overwrite, multi-append, and undefined/null coercion', async () => {
	const { VirtualHeaders, VirtualURLSearchParams, VirtualFormData } =
		await loadWebPlatform();

	// VirtualHeaders set() case-insensitive overwrite (E298) and mixed-case multi-append (E299)
	const h = new VirtualHeaders();
	h.append('X-A', '1');
	h.append('x-a', '2');
	h.append('X-a', '3');
	assert.equal(h.get('x-a'), '1, 2, 3');
	h.set('x-a', 'updated');
	assert.equal(h.get('X-A'), 'updated');

	// VirtualURLSearchParams sort/missing/undefined edges (E260/E261)
	const sp = new VirtualURLSearchParams('b=2&a=3');
	assert.equal(sp.has('a', '3'), true);
	assert.equal(sp.has('a', '99'), false);
	assert.equal(sp.get('missing'), null);
	assert.deepEqual(sp.getAll('missing'), []);
	sp.delete('missing');
	sp.append('u', undefined);
	assert.equal(sp.get('u'), 'undefined');
	sp.sort();
	assert.equal(sp.toString(), 'a=3&b=2&u=undefined');

	// VirtualFormData append/set null/undefined and newline preservation (E263-E265)
	const fd = new VirtualFormData();
	fd.set('empty', 'val');
	assert.equal(fd.get('empty'), 'val');
	fd.set('u', undefined);
	assert.equal(fd.get('u'), 'undefined');
	fd.append('n', null);
	assert.equal(fd.get('n'), 'null');
	fd.append('k', 'a\nb');
	assert.equal(fd.get('k'), 'a\nb');
	assert.equal(fd.has('missing'), false);
	assert.deepEqual(fd.getAll('missing'), []);
});
