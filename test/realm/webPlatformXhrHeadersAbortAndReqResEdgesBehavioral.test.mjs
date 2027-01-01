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

test('VirtualXMLHttpRequest resolves baseURL, sets Basic auth, filters Set-Cookie, and guards state transitions', async () => {
	const { VirtualXMLHttpRequest, VirtualHeaders, VirtualResponse } =
		await loadWebPlatform();

	let seenReq = null;
	const xhr = new VirtualXMLHttpRequest({
		baseURL: 'https://example.test/api/',
		transport: async (req) => {
			seenReq = req;
			const headers = new VirtualHeaders([
				['content-type', 'text/plain'],
				['x-custom', 'ok'],
				['set-cookie', 'sid=secret; Path=/'],
				['set-cookie2', 'old=1'],
			]);
			return new VirtualResponse('done', {
				status: 200,
				statusText: 'OK',
				headers,
				url: req.url,
			});
		},
	});

	assert.throws(
		() => xhr.setRequestHeader('x-early', '1'),
		(err) => err && err.name === 'InvalidStateError',
	);
	assert.throws(
		() => xhr.send(),
		(err) => err && err.name === 'InvalidStateError',
	);
	assert.equal(xhr.getResponseHeader('x-custom'), null);
	assert.equal(xhr.getAllResponseHeaders(), '');

	xhr.open('GET', 'items?p=1', true, 'alice', 'pw');
	xhr.withCredentials = true;
	xhr.setRequestHeader('x-multi', 'a');
	xhr.setRequestHeader('x-multi', 'b');

	await new Promise((resolve, reject) => {
		xhr.onload = resolve;
		xhr.onerror = reject;
		xhr.send('ignored-for-get');
	});

	assert.equal(seenReq.url, 'https://example.test/api/items?p=1');
	assert.equal(seenReq.credentials, 'include');
	assert.equal(
		seenReq.headers.get('authorization'),
		`Basic ${btoa('alice:pw')}`,
	);
	assert.equal(seenReq.headers.get('x-multi'), 'a, b');
	assert.equal(await seenReq.text(), '');

	assert.equal(xhr.status, 200);
	assert.equal(xhr.responseText, 'done');
	assert.equal(xhr.getResponseHeader('x-custom'), 'ok');
	assert.equal(xhr.getResponseHeader('set-cookie'), null);
	assert.equal(xhr.getResponseHeader('set-cookie2'), null);
	assert.equal(xhr.getResponseHeader('bad header'), null);
	assert.equal(
		xhr.getAllResponseHeaders(),
		'content-type: text/plain\r\nx-custom: ok\r\n',
	);
	assert.throws(
		() => xhr.overrideMimeType('text/html'),
		(err) => err && err.name === 'InvalidStateError',
	);
});

test('VirtualResponse ok bounds and clone guards after body consumption', async () => {
	const { VirtualResponse } = await loadWebPlatform();

	assert.equal(new VirtualResponse(null, { status: 200 }).ok, true);
	assert.equal(new VirtualResponse(null, { status: 299 }).ok, true);
	assert.equal(new VirtualResponse(null, { status: 300 }).ok, false);
	assert.equal(new VirtualResponse(null, { status: 404 }).ok, false);
	assert.equal(new VirtualResponse(null, { status: 500 }).ok, false);

	const r1 = new VirtualResponse('abc');
	await r1.arrayBuffer();
	assert.equal(r1.bodyUsed, true);
	assert.throws(() => r1.clone(), TypeError);

	const r2 = new VirtualResponse('{"k":1}');
	assert.deepEqual(await r2.json(), { k: 1 });
	assert.equal(r2.bodyUsed, true);
	assert.throws(() => r2.clone(), TypeError);
});
