import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualResponse,
					VirtualXMLHttpRequest,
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

test('VirtualXMLHttpRequest supports statusText, overrideMimeType, timeout, withCredentials, and non-Latin1 header rejection', async () => {
	const { VirtualResponse, VirtualXMLHttpRequest } = await loadWebPlatform();

	const xhr = new VirtualXMLHttpRequest({
		transport: async () =>
			new VirtualResponse('ok', {
				status: 201,
				statusText: 'Created',
				headers: { 'content-type': 'text/plain' },
			}),
	});

	assert.equal(xhr.timeout, 0);
	assert.equal(xhr.withCredentials, false);
	xhr.timeout = 1500;
	xhr.withCredentials = true;
	assert.equal(xhr.timeout, 1500);
	assert.equal(xhr.withCredentials, true);

	xhr.open('GET', 'https://example.com/data');
	xhr.overrideMimeType('text/xml');

	// Non-ISO-8859-1 code points in setRequestHeader value throw TypeError.
	assert.throws(() => xhr.setRequestHeader('X-A', '1\u01002'), TypeError);

	await new Promise((resolve) => {
		xhr.addEventListener('loadend', resolve);
		xhr.send();
	});

	assert.equal(xhr.readyState, 4);
	assert.equal(xhr.status, 201);
	assert.equal(xhr.statusText, 'Created');
	assert.equal(xhr.responseText, 'ok');
});
