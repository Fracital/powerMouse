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

test('VirtualXMLHttpRequest lifecycle, responseType guards, and malformed JSON handling', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadWebPlatform();

	const makeXhr = (body, status = 200, headers = {}) =>
		new VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
			transport: async () => new VirtualResponse(body, { status, headers }),
		});

	// Lifecycle + responseType allowed while OPENED, invalid enum ignored
	const states = [];
	const okXhr = makeXhr('{"ok":true,"n":42}', 200, {
		'content-type': 'application/json',
	});
	okXhr.onreadystatechange = () => states.push(okXhr.readyState);
	assert.equal(okXhr.readyState, VirtualXMLHttpRequest.UNSENT);
	okXhr.open('GET', '/data.json');
	assert.equal(okXhr.readyState, VirtualXMLHttpRequest.OPENED);
	okXhr.responseType = 'json';
	assert.equal(okXhr.responseType, 'json');
	okXhr.responseType = 'not-a-valid-type';
	assert.equal(okXhr.responseType, 'json');

	await new Promise((resolve) => {
		okXhr.onloadend = resolve;
		okXhr.send();
	});
	assert.equal(okXhr.readyState, VirtualXMLHttpRequest.DONE);
	assert.equal(okXhr.status, 200);
	assert.deepEqual(okXhr.response, { ok: true, n: 42 });
	assert.ok(states.includes(VirtualXMLHttpRequest.OPENED));
	assert.ok(states.includes(VirtualXMLHttpRequest.DONE));

	// Setting responseType in DONE throws InvalidStateError
	assert.throws(
		() => {
			okXhr.responseType = 'text';
		},
		(err) => err && err.name === 'InvalidStateError',
	);

	// Reading responseText when responseType === 'json' throws InvalidStateError
	assert.throws(
		() => {
			void okXhr.responseText;
		},
		(err) => err && err.name === 'InvalidStateError',
	);

	// Malformed JSON returns null with status 200
	const badJsonXhr = makeXhr('{broken json', 200, {
		'content-type': 'application/json',
	});
	badJsonXhr.open('GET', '/bad.json');
	badJsonXhr.responseType = 'json';
	await new Promise((resolve) => {
		badJsonXhr.onloadend = resolve;
		badJsonXhr.send();
	});
	assert.equal(badJsonXhr.status, 200);
	assert.equal(badJsonXhr.response, null);

	// arraybuffer responseType returns ArrayBuffer
	const bufXhr = makeXhr('hello', 200, { 'content-type': 'text/plain' });
	bufXhr.open('GET', '/hello.txt');
	bufXhr.responseType = 'arraybuffer';
	await new Promise((resolve) => {
		bufXhr.onloadend = resolve;
		bufXhr.send();
	});
	assert.ok(bufXhr.response instanceof ArrayBuffer);
	assert.equal(
		new TextDecoder().decode(new Uint8Array(bufXhr.response)),
		'hello',
	);
});
