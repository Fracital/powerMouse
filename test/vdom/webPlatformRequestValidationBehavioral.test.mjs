import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualRequest, VirtualURL } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualRequest rejects forbidden HTTP methods case-insensitively (E189)', async () => {
	const { VirtualRequest } = await loadModules();

	for (const method of [
		'CONNECT',
		'TRACE',
		'TRACK',
		'connect',
		'trace',
		'TrAcK',
	]) {
		assert.throws(
			() => new VirtualRequest('https://example.com/', { method }),
			TypeError,
			`Expected ${method} to throw TypeError`,
		);
	}

	const getReq = new VirtualRequest('https://example.com/', { method: 'get' });
	assert.equal(getReq.method, 'GET');
	const patchReq = new VirtualRequest('https://example.com/', {
		method: 'patch',
	});
	assert.equal(patchReq.method, 'patch');
});

test('VirtualRequest parses URL, encodes spaces, and rejects invalid or credentialed URLs (E191)', async () => {
	const { VirtualRequest, VirtualURL } = await loadModules();

	const encoded = new VirtualRequest('https://example.com/a b');
	assert.equal(encoded.url, 'https://example.com/a%20b');

	const fromVUrl = new VirtualRequest(new VirtualURL('https://example.com/ok'));
	assert.equal(fromVUrl.url, 'https://example.com/ok');

	assert.throws(() => new VirtualRequest('not a url'), TypeError);
	assert.throws(
		() => new VirtualRequest('https://user:pass@example.com/'),
		TypeError,
	);
	assert.throws(
		() => new VirtualRequest('https://user@example.com/'),
		TypeError,
	);
	assert.throws(
		() => new VirtualRequest('https://:pass@example.com/'),
		TypeError,
	);
});
