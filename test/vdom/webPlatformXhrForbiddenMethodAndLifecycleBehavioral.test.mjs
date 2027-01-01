import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualXMLHttpRequest } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualXMLHttpRequest.open rejects CONNECT, TRACE, and TRACK case-insensitively with SecurityError', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	const xhr = new VirtualXMLHttpRequest();

	for (const method of [
		'CONNECT',
		'connect',
		'TRACE',
		'TrAcE',
		'TRACK',
		'track',
	]) {
		assert.throws(
			() => xhr.open(method, 'https://example.test/x'),
			(err) => err.name === 'SecurityError' && err.code === 18,
			method,
		);
	}
});

test('VirtualXMLHttpRequest covers pre-send state, duplicate header combine, and abort() in DONE', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	let capturedHeaders = null;
	const xhr = new VirtualXMLHttpRequest({
		transport: async (req) => {
			capturedHeaders = req.headers;
			return {
				status: 200,
				statusText: 'OK',
				headers: { 'content-type': 'text/plain' },
				body: new TextEncoder().encode('done'),
			};
		},
	});

	// Pre-send state (E174).
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);
	assert.equal(xhr.statusText, '');
	assert.equal(xhr.getResponseHeader('content-type'), null);
	assert.equal(xhr.getAllResponseHeaders(), '');

	xhr.open('GET', 'https://example.test/item');
	// Duplicate case-insensitive headers combine with ", " (E176).
	xhr.setRequestHeader('X-Dup', '1');
	xhr.setRequestHeader('x-dup', '2');
	xhr.send();
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(capturedHeaders?.get('x-dup'), '1, 2');
	assert.equal(xhr.readyState, 4);
	// Resetting via abort() in DONE sets readyState and status to 0 (E175).
	xhr.abort();
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);
});
