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

test('VirtualXMLHttpRequest enforces sync/state guards on responseType, timeout, and withCredentials', async () => {
	const { VirtualXMLHttpRequest, VirtualDOMException, VirtualResponse } =
		await loadWebPlatform();

	// Async defaults and mutations in UNSENT / OPENED
	const asyncXhr = new VirtualXMLHttpRequest({
		baseURL: 'https://example.com/',
		transport: async () => new VirtualResponse('ok', { status: 200 }),
	});
	assert.equal(asyncXhr.timeout, 0);
	assert.equal(asyncXhr.withCredentials, false);
	asyncXhr.timeout = 500;
	asyncXhr.withCredentials = true;
	assert.equal(asyncXhr.timeout, 500);
	assert.equal(asyncXhr.withCredentials, true);

	asyncXhr.open('GET', '/async', true);
	asyncXhr.responseType = 'text';
	asyncXhr.timeout = 100;
	asyncXhr.withCredentials = false;
	assert.equal(asyncXhr.timeout, 100);
	assert.equal(asyncXhr.withCredentials, false);

	await new Promise((resolve) => {
		asyncXhr.onloadend = resolve;
		asyncXhr.send();
	});

	// withCredentials throws InvalidStateError after send / in DONE
	assert.throws(
		() => {
			asyncXhr.withCredentials = true;
		},
		(err) =>
			err instanceof VirtualDOMException && err.name === 'InvalidStateError',
	);

	// Synchronous open(..., false) rejects responseType, timeout, and withCredentials
	const syncXhr = new VirtualXMLHttpRequest({
		baseURL: 'https://example.com/',
	});
	syncXhr.open('GET', '/sync', false);

	for (const fn of [
		() => {
			syncXhr.responseType = 'json';
		},
		() => {
			syncXhr.timeout = 1000;
		},
		() => {
			syncXhr.withCredentials = true;
		},
	]) {
		assert.throws(
			fn,
			(err) =>
				err instanceof VirtualDOMException && err.name === 'InvalidAccessError',
		);
	}
});
