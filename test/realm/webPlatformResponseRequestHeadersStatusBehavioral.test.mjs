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

test('VirtualResponse and VirtualRequest preserve headers isolation, default Content-Type, redirect, and statusText', async () => {
	const { VirtualResponse, VirtualRequest, VirtualHeaders } =
		await loadWebPlatform();

	// Source Headers mutations do not leak into constructed Response or Request
	const sharedHeaders = new VirtualHeaders({ 'x-orig': '1' });
	const res = new VirtualResponse('plain', {
		status: 201,
		statusText: 'Created',
		headers: sharedHeaders,
	});
	const req = new VirtualRequest('https://example.com/item', {
		method: 'POST',
		body: 'data',
		headers: sharedHeaders,
	});
	sharedHeaders.set('x-orig', 'mutated');
	sharedHeaders.set('x-extra', 'yes');

	assert.equal(res.headers.get('x-orig'), '1');
	assert.equal(res.headers.get('x-extra'), null);
	assert.equal(res.headers.get('content-type'), 'text/plain;charset=UTF-8');
	assert.equal(res.status, 201);
	assert.equal(res.statusText, 'Created');
	assert.equal(res.ok, true);

	assert.equal(req.headers.get('x-orig'), '1');
	assert.equal(req.headers.get('x-extra'), null);
	assert.equal(req.headers.get('content-type'), 'text/plain;charset=UTF-8');

	// Non-ok status and Response.redirect edge cases
	const notFound = new VirtualResponse('missing', {
		status: 404,
		statusText: 'Not Found',
	});
	assert.equal(notFound.ok, false);
	assert.equal(notFound.statusText, 'Not Found');

	const redir = VirtualResponse.redirect('https://example.org/new', 307);
	assert.equal(redir.status, 307);
	assert.equal(redir.headers.get('location'), 'https://example.org/new');
	assert.equal(redir.ok, false);

	const defaultRedir = VirtualResponse.redirect('https://example.org/def');
	assert.equal(defaultRedir.status, 302);
	assert.equal(defaultRedir.headers.get('location'), 'https://example.org/def');
	assert.throws(
		() => VirtualResponse.redirect('https://example.org/bad', 200),
		RangeError,
	);
});
