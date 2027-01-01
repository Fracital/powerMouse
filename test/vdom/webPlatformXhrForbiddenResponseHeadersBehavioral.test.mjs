import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualXMLHttpRequest, VirtualResponse } from './src/realm/mdnWebPlatform.ts';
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

test('VirtualXMLHttpRequest hides Set-Cookie and Set-Cookie2 while exposing safe headers (E187)', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadModules();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () =>
			new VirtualResponse('ok', {
				status: 200,
				headers: [
					['Set-Cookie', 'session=secret; HttpOnly'],
					['Set-Cookie2', 'legacy=1'],
					['X-Safe', 'visible'],
					['Content-Type', 'text/plain'],
				],
			}),
	});

	await new Promise((resolve, reject) => {
		xhr.addEventListener('load', () => resolve());
		xhr.addEventListener('error', () => reject(new Error('unexpected error')));
		xhr.open('GET', 'https://example.com/data');
		xhr.send();
	});

	assert.equal(xhr.getResponseHeader('Set-Cookie'), null);
	assert.equal(xhr.getResponseHeader('set-cookie'), null);
	assert.equal(xhr.getResponseHeader('Set-Cookie2'), null);
	assert.equal(xhr.getResponseHeader('set-cookie2'), null);
	assert.equal(xhr.getResponseHeader('X-Safe'), 'visible');
	assert.equal(xhr.getResponseHeader('x-safe'), 'visible');
	assert.equal(xhr.getResponseHeader('Content-Type'), 'text/plain');
	assert.equal(xhr.getResponseHeader('X-Missing'), null);

	const raw = xhr.getAllResponseHeaders();
	assert.equal(raw.toLowerCase().includes('set-cookie'), false);
	assert.equal(raw.includes('x-safe: visible\r\n'), true);
	assert.equal(raw.includes('content-type: text/plain\r\n'), true);
	assert.equal(raw.endsWith('\r\n'), true);
});
