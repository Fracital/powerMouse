import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualXMLHttpRequest,
					VirtualResponse,
				} from './src/realm/mdnWebPlatform.ts';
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

async function runXhr(responseType, bodyText, contentType = 'text/plain') {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadWebPlatform();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () =>
			new VirtualResponse(bodyText, {
				status: 200,
				statusText: 'OK',
				headers: { 'content-type': contentType },
			}),
	});
	xhr.open('GET', 'https://example.test/data');
	xhr.responseType = responseType;
	await new Promise((resolve) => {
		xhr.addEventListener('loadend', resolve);
		xhr.send();
	});
	return xhr;
}

test('VirtualXMLHttpRequest supports responseType blob, arraybuffer, json, and document', async () => {
	// blob (E232): size/text match payload; responseText throws InvalidStateError.
	const blobXhr = await runXhr('blob', 'hello', 'text/plain');
	assert.equal(blobXhr.response.size, 5);
	assert.equal(blobXhr.response.type, 'text/plain');
	assert.equal(await blobXhr.response.text(), 'hello');
	assert.throws(
		() => blobXhr.responseText,
		(err) => err.name === 'InvalidStateError',
	);

	// arraybuffer: exact byte copy; responseText throws InvalidStateError.
	const abXhr = await runXhr('arraybuffer', 'abcdefg');
	assert.ok(abXhr.response instanceof ArrayBuffer);
	assert.equal(abXhr.response.byteLength, 7);
	assert.equal(
		new TextDecoder().decode(new Uint8Array(abXhr.response)),
		'abcdefg',
	);
	assert.throws(
		() => abXhr.responseText,
		(err) => err.name === 'InvalidStateError',
	);

	// json: valid JSON parses, malformed JSON yields null.
	const jsonOk = await runXhr('json', '{"a":1}', 'application/json');
	assert.deepEqual(jsonOk.response, { a: 1 });
	const jsonBad = await runXhr('json', '{nope', 'application/json');
	assert.equal(jsonBad.response, null);

	// document: returns null in realm-only XHR without throwing.
	const docXhr = await runXhr('document', '<p>hi</p>', 'text/html');
	assert.equal(docXhr.response, null);
});
