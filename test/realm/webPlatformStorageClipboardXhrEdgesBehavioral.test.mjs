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

test('VirtualStorageManager tracks dynamic usage and allowPersist gate', async () => {
	const { VirtualStorageManager } = await loadWebPlatform();

	let bytes = 1024;
	const denied = new VirtualStorageManager({ usage: () => bytes });
	assert.deepEqual(await denied.estimate(), {
		quota: 50 * 1024 * 1024,
		usage: 1024,
	});
	bytes = 4096;
	assert.equal((await denied.estimate()).usage, 4096);
	assert.equal(await denied.persisted(), false);
	assert.equal(await denied.persist(), false);
	assert.equal(await denied.persisted(), false);

	const granted = new VirtualStorageManager({
		quota: 8192,
		usage: 128,
		allowPersist: true,
	});
	assert.deepEqual(await granted.estimate(), { quota: 8192, usage: 128 });
	assert.equal(await granted.persist(), true);
	assert.equal(await granted.persisted(), true);
});

test('VirtualClipboard defaults to empty string and coerces written values', async () => {
	const { VirtualClipboard } = await loadWebPlatform();

	const cb = new VirtualClipboard();
	assert.equal(await cb.readText(), '');
	await cb.writeText('hello');
	assert.equal(await cb.readText(), 'hello');
	await cb.writeText(12345);
	assert.equal(await cb.readText(), '12345');
});

test('VirtualXMLHttpRequest covers timeout clamping, unknown responseType ignore, responseText/responseXML guards, and blob overrideMimeType', async () => {
	const { VirtualXMLHttpRequest, VirtualBlob, VirtualResponse } =
		await loadWebPlatform();

	const xhr = new VirtualXMLHttpRequest({
		transport: async () =>
			new VirtualResponse('{"a":1}', {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
	});

	xhr.timeout = -10;
	assert.equal(xhr.timeout, 0);
	xhr.timeout = NaN;
	assert.equal(xhr.timeout, 0);
	xhr.timeout = Infinity;
	assert.equal(xhr.timeout, 0);
	xhr.timeout = 250.9;
	assert.equal(xhr.timeout, 250);

	xhr.responseType = 'blob';
	xhr.responseType = 'not-a-valid-type';
	assert.equal(xhr.responseType, 'blob');

	assert.throws(
		() => xhr.responseText,
		(err) => err && err.name === 'InvalidStateError',
	);
	assert.throws(
		() => xhr.responseXML,
		(err) => err && err.name === 'InvalidStateError',
	);

	xhr.responseType = 'document';
	assert.equal(xhr.responseXML, null);

	xhr.responseType = 'blob';
	xhr.open('GET', 'https://example.test/data.json');
	xhr.overrideMimeType('text/plain');
	await new Promise((resolve, reject) => {
		xhr.onload = resolve;
		xhr.onerror = reject;
		xhr.send();
	});

	assert.ok(xhr.response instanceof VirtualBlob);
	assert.equal(xhr.response.type, 'text/plain');
	assert.equal(await xhr.response.text(), '{"a":1}');
});
