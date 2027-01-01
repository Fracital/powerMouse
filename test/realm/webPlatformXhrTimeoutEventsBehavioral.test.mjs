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

test('VirtualXMLHttpRequest timeout fires timeout then loadend, suppresses late load, and sets DONE with status 0', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadWebPlatform();

	let resolveLate;
	const xhr = new VirtualXMLHttpRequest({
		baseURL: 'https://example.com/',
		transport: () =>
			new Promise((resolve) => {
				resolveLate = () =>
					resolve(new VirtualResponse('late', { status: 200 }));
			}),
	});

	const events = [];
	xhr.ontimeout = () => events.push('timeout');
	xhr.onload = () => events.push('load');
	xhr.onabort = () => events.push('abort');
	xhr.onloadend = () => events.push('loadend');

	xhr.open('GET', '/slow', true);
	xhr.timeout = 15;
	await new Promise((resolve) => {
		const orig = xhr.onloadend;
		xhr.onloadend = () => {
			orig();
			resolve();
		};
		xhr.send();
	});

	assert.deepEqual(events, ['timeout', 'loadend']);
	assert.equal(xhr.readyState, VirtualXMLHttpRequest.DONE);
	assert.equal(xhr.status, 0);

	// Late transport resolution must not trigger load or overwrite status
	resolveLate();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(events, ['timeout', 'loadend']);
	assert.equal(xhr.readyState, VirtualXMLHttpRequest.DONE);
	assert.equal(xhr.status, 0);
});
