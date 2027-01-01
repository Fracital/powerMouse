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

test('VirtualHeaders exposes Symbol.toStringTag Headers and Symbol.iterator === entries', async () => {
	const { VirtualHeaders } = await loadWebPlatform();
	const h = new VirtualHeaders([
		['X-B', '2'],
		['X-A', '1'],
	]);

	assert.equal(Object.prototype.toString.call(h), '[object Headers]');
	assert.equal(h[Symbol.toStringTag], 'Headers');
	assert.equal(h[Symbol.iterator], h.entries);
	assert.equal(
		VirtualHeaders.prototype[Symbol.iterator],
		VirtualHeaders.prototype.entries,
	);
	assert.deepEqual(
		[...h],
		[
			['x-a', '1'],
			['x-b', '2'],
		],
	);
});
