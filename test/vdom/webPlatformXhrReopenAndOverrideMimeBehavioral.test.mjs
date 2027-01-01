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

test('VirtualXMLHttpRequest allows overrideMimeType in UNSENT/OPENED and clears headers on re-open', async () => {
	const { VirtualResponse, VirtualXMLHttpRequest } = await loadWebPlatform();

	let seenMethod = '';
	let seenUrl = '';
	let seenFirstHeader = null;

	const xhr = new VirtualXMLHttpRequest({
		transport: async (req) => {
			seenMethod = req.method;
			seenUrl = req.url;
			seenFirstHeader = req.headers.get('x-first');
			return new VirtualResponse('ok', { status: 200 });
		},
	});

	// overrideMimeType succeeds in UNSENT and OPENED states.
	xhr.overrideMimeType('text/plain');
	xhr.open('GET', 'https://example.com/first');
	xhr.overrideMimeType('application/json');
	xhr.setRequestHeader('X-First', '1');

	// Calling open() again in OPENED state keeps readyState=1, switches method/url, and clears headers.
	xhr.open('POST', 'https://example.com/second');
	assert.equal(xhr.readyState, 1);

	await new Promise((resolve) => {
		xhr.addEventListener('loadend', resolve);
		xhr.send();
	});

	assert.equal(seenMethod, 'POST');
	assert.equal(seenUrl, 'https://example.com/second');
	assert.equal(seenFirstHeader, null);
});
