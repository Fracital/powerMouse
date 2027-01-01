import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualRequest,
					VirtualResponse,
					VirtualURLSearchParams,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualResponse and VirtualRequest handle both VirtualURLSearchParams and native URLSearchParams', async () => {
	const { VirtualRequest, VirtualResponse, VirtualURLSearchParams } =
		await loadWebPlatform();

	const expectedType = 'application/x-www-form-urlencoded;charset=UTF-8';

	// VirtualURLSearchParams body.
	const r1 = new VirtualResponse(new VirtualURLSearchParams('a=1&b=two'));
	assert.equal(r1.headers.get('content-type'), expectedType);
	assert.equal(await r1.text(), 'a=1&b=two');

	// Native host URLSearchParams body.
	const r2 = new VirtualResponse(new URLSearchParams('x=10&y=20'));
	assert.equal(r2.headers.get('content-type'), expectedType);
	assert.equal(await r2.text(), 'x=10&y=20');

	// Explicit Content-Type header is preserved.
	const r3 = new VirtualResponse(new URLSearchParams('k=v'), {
		headers: { 'content-type': 'text/custom' },
	});
	assert.equal(r3.headers.get('content-type'), 'text/custom');

	// VirtualRequest also sets the form-urlencoded Content-Type.
	const req = new VirtualRequest('https://example.com/submit', {
		method: 'POST',
		body: new URLSearchParams('foo=bar'),
	});
	assert.equal(req.headers.get('content-type'), expectedType);
	assert.equal(await req.text(), 'foo=bar');
});
