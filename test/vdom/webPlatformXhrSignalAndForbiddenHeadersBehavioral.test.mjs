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

test('VirtualEventEmitter supports { once, signal } on VirtualXMLHttpRequest', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	const xhr = new VirtualXMLHttpRequest();

	let onceCount = 0;
	xhr.addEventListener('custom', () => onceCount++, { once: true });
	xhr.dispatchEvent({ type: 'custom', target: xhr, currentTarget: xhr });
	xhr.dispatchEvent({ type: 'custom', target: xhr, currentTarget: xhr });
	assert.equal(onceCount, 1);

	const ac = new AbortController();
	let sigCount = 0;
	xhr.addEventListener('sig', () => sigCount++, { signal: ac.signal });
	xhr.dispatchEvent({ type: 'sig', target: xhr, currentTarget: xhr });
	ac.abort();
	xhr.dispatchEvent({ type: 'sig', target: xhr, currentTarget: xhr });
	assert.equal(sigCount, 1);

	// Already-aborted signal never registers listener.
	let neverCount = 0;
	xhr.addEventListener('sig', () => neverCount++, { signal: ac.signal });
	xhr.dispatchEvent({ type: 'sig', target: xhr, currentTarget: xhr });
	assert.equal(neverCount, 0);
});

test('VirtualXMLHttpRequest.setRequestHeader ignores Fetch forbidden headers', async () => {
	const { VirtualXMLHttpRequest } = await loadWebPlatform();
	let capturedHeaders = null;
	const xhr = new VirtualXMLHttpRequest({
		transport: async (req) => {
			capturedHeaders = req.headers;
			return {
				status: 200,
				statusText: 'OK',
				headers: { 'content-type': 'text/plain' },
				body: new TextEncoder().encode('ok'),
			};
		},
	});

	xhr.open('GET', 'https://example.test/data');
	for (const [k, v] of [
		['Cookie', 'evil=1'],
		['Host', 'spoof.test'],
		['Origin', 'https://evil.test'],
		['Referer', 'https://evil.test/'],
		['Proxy-Authorization', 'Basic x'],
		['Sec-Fetch-Mode', 'navigate'],
		['X-Allowed', 'keep-me'],
	]) {
		xhr.setRequestHeader(k, v);
	}
	xhr.send();
	await new Promise((r) => setTimeout(r, 10));

	assert.ok(capturedHeaders);
	assert.equal(capturedHeaders.get('cookie'), null);
	assert.equal(capturedHeaders.get('host'), null);
	assert.equal(capturedHeaders.get('origin'), null);
	assert.equal(capturedHeaders.get('referer'), null);
	assert.equal(capturedHeaders.get('proxy-authorization'), null);
	assert.equal(capturedHeaders.get('sec-fetch-mode'), null);
	assert.equal(capturedHeaders.get('x-allowed'), 'keep-me');
});
