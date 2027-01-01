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

test('VirtualXMLHttpRequest.abort() in flight fires abort and loadend, suppresses late load, and resets state', async () => {
	const { VirtualResponse, VirtualXMLHttpRequest } = await loadWebPlatform();

	let resolveTransport;
	const xhr = new VirtualXMLHttpRequest({
		transport: () =>
			new Promise((resolve) => {
				resolveTransport = resolve;
			}),
	});

	const events = [];
	xhr.addEventListener('abort', () => events.push('abort'));
	xhr.addEventListener('load', () => events.push('load'));
	xhr.addEventListener('loadend', () => events.push('loadend'));

	xhr.open('GET', 'https://example.com/slow');
	xhr.send();
	// Allow the transport callback to start before aborting in flight.
	await Promise.resolve();
	xhr.abort();

	assert.deepEqual(events, ['abort', 'loadend']);
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);

	// Resolving the underlying transport after abort must not emit a late load event.
	resolveTransport?.(new VirtualResponse('late', { status: 200 }));
	await new Promise((resolve) => setTimeout(resolve, 10));

	assert.deepEqual(events, ['abort', 'loadend']);
	assert.equal(xhr.readyState, 0);
	assert.equal(xhr.status, 0);
});
