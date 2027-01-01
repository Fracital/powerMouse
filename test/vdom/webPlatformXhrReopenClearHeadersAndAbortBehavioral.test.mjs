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

test('VirtualXMLHttpRequest.open clears prior headers and resets response state when re-opened', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	const seen = [];
	const xhr = new VirtualXMLHttpRequest({
		transport: async (req) => {
			seen.push({ method: req.method, url: req.url, headers: req.headers });
			return {
				status: 200,
				statusText: 'OK',
				headers: { 'content-type': 'text/plain' },
				body: new TextEncoder().encode('ok'),
			};
		},
	});

	xhr.open('GET', 'https://example.test/first');
	xhr.setRequestHeader('X-First', '1');
	assert.equal(xhr.readyState, 1);

	// Re-open in OPENED state: switches method/url and drops X-First.
	xhr.open('POST', 'https://example.test/second');
	assert.equal(xhr.readyState, 1);
	xhr.setRequestHeader('X-Second', '2');
	xhr.send();
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(seen.length, 1);
	assert.equal(seen[0].method, 'POST');
	assert.equal(seen[0].url, 'https://example.test/second');
	assert.equal(seen[0].headers.get('x-first'), null);
	assert.equal(seen[0].headers.get('x-second'), '2');
});

test('VirtualXMLHttpRequest.abort resets readyState and response getters cleanly', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () => ({
			status: 200,
			statusText: 'OK',
			headers: { 'content-type': 'text/plain', 'x-echo': 'yes' },
			body: new TextEncoder().encode('payload'),
		}),
	});

	// abort() in UNSENT is a safe no-op.
	assert.doesNotThrow(() => xhr.abort());
	assert.equal(xhr.readyState, 0);

	// abort() in OPENED resets to UNSENT without throwing.
	xhr.open('GET', 'https://example.test/pending');
	assert.equal(xhr.readyState, 1);
	xhr.abort();
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);
	assert.equal(xhr.statusText, '');
	assert.equal(xhr.getResponseHeader('x-echo'), null);
	assert.equal(xhr.getAllResponseHeaders(), '');

	// After send completes, abort() resets back to UNSENT.
	xhr.open('GET', 'https://example.test/done');
	xhr.send();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(xhr.readyState, 4);
	xhr.abort();
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);
});
