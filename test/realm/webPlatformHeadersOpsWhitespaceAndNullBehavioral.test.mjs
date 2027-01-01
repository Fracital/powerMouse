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

test('VirtualHeaders rejects whitespace names, coerces null keys, appends empty values, and handles missing keys', async () => {
	const { VirtualHeaders } = await loadWebPlatform();
	const h = new VirtualHeaders();

	// Missing-key operations (E273)
	assert.equal(h.get('x-missing'), null);
	assert.equal(h.has('x-missing'), false);
	assert.doesNotThrow(() => h.delete('x-missing'));

	// Whitespace-padded names throw TypeError across get/has/delete (E278/E279)
	for (const bad of [' X-A ', 'X A', 'X:A', '', 'X\nA']) {
		assert.throws(() => h.get(bad), TypeError, `get(${JSON.stringify(bad)})`);
		assert.throws(() => h.has(bad), TypeError, `has(${JSON.stringify(bad)})`);
		assert.throws(
			() => h.delete(bad),
			TypeError,
			`delete(${JSON.stringify(bad)})`,
		);
	}

	// Null key coerces to 'null' (E280)
	h.append(null, '1');
	assert.equal(h.get(null), '1');
	assert.equal(h.get('null'), '1');
	assert.equal(h.has(null), true);

	// Appending empty string produces trailing ', ' separator (E281)
	h.append('X-A', '1');
	h.append('X-A', '');
	assert.equal(h.get('x-a'), '1, ');

	// set() trims ASCII spaces (E283)
	h.set('X-B', ' 2 ');
	assert.equal(h.get('x-b'), '2');
});
