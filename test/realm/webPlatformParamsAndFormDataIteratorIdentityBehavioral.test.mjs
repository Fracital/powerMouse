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

test('VirtualURLSearchParams and VirtualFormData alias Symbol.iterator to entries per WebIDL', async () => {
	const { VirtualURLSearchParams, VirtualFormData, VirtualHeaders } =
		await loadWebPlatform();

	assert.equal(
		VirtualURLSearchParams.prototype[Symbol.iterator],
		VirtualURLSearchParams.prototype.entries,
	);
	assert.equal(
		VirtualFormData.prototype[Symbol.iterator],
		VirtualFormData.prototype.entries,
	);
	assert.equal(
		VirtualHeaders.prototype[Symbol.iterator],
		VirtualHeaders.prototype.entries,
	);

	const params = new VirtualURLSearchParams('a=1&b=2');
	assert.equal(params[Symbol.iterator], params.entries);
	assert.deepEqual(Array.from(params), [
		['a', '1'],
		['b', '2'],
	]);

	const fd = new VirtualFormData();
	fd.append('x', '10');
	fd.append('y', '20');
	assert.equal(fd[Symbol.iterator], fd.entries);
	assert.deepEqual(Array.from(fd), [
		['x', '10'],
		['y', '20'],
	]);
});
