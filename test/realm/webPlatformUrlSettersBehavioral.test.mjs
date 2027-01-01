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

test('VirtualURL setters normalize pathname, port, protocol/origin, credentials, and toJSON', async () => {
	const { VirtualURL } = await loadWebPlatform();

	const u = new VirtualURL('https://example.com:8443/old?a=1#top');
	assert.equal(u.origin, 'https://example.com:8443');

	u.pathname = '/new/path';
	assert.equal(u.pathname, '/new/path');
	assert.equal(u.href, 'https://example.com:8443/new/path?a=1#top');

	u.port = '443';
	assert.equal(u.port, '');
	assert.equal(u.origin, 'https://example.com');

	u.port = '8080';
	assert.equal(u.port, '8080');
	assert.equal(u.origin, 'https://example.com:8080');

	u.protocol = 'http:';
	assert.equal(u.protocol, 'http:');
	assert.equal(u.origin, 'http://example.com:8080');

	u.port = '80';
	assert.equal(u.port, '');
	assert.equal(u.origin, 'http://example.com');

	u.username = 'alice';
	u.password = 's3cret';
	assert.equal(u.username, 'alice');
	assert.equal(u.password, 's3cret');
	assert.equal(u.toJSON(), 'http://alice:s3cret@example.com/new/path?a=1#top');
});
