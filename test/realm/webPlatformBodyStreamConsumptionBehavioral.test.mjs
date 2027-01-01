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

test('VirtualResponse and VirtualRequest lock bodyUsed across consumers, guard clone after read, and handle null bodies', async () => {
	const { VirtualResponse, VirtualRequest } = await loadWebPlatform();

	const consumers = [
		['text', (r) => r.text(), '{"a":1}'],
		['json', (r) => r.json(), { a: 1 }],
		['arrayBuffer', (r) => r.arrayBuffer(), null],
		['blob', (r) => r.blob(), null],
		['bytes', (r) => r.bytes(), null],
	];

	for (const [name, read, expected] of consumers) {
		const res = new VirtualResponse('{"a":1}', {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
		assert.equal(res.bodyUsed, false, `${name} before read`);
		const val = await read(res);
		assert.equal(res.bodyUsed, true, `${name} after read`);
		if (expected !== null) {
			assert.deepEqual(val, expected, `${name} value`);
		}
		await assert.rejects(() => res.text(), TypeError, `${name} second read`);
		assert.throws(() => res.clone(), TypeError, `${name} clone after read`);
	}

	const req = new VirtualRequest('https://example.com/upload', {
		method: 'POST',
		body: 'payload',
	});
	const reqClone = req.clone();
	assert.equal(req.bodyUsed, false);
	assert.equal(await req.text(), 'payload');
	assert.equal(req.bodyUsed, true);
	await assert.rejects(() => req.text(), TypeError);
	assert.throws(() => req.clone(), TypeError);
	assert.equal(await reqClone.text(), 'payload');

	for (const status of [204, 205, 304]) {
		const res = new VirtualResponse(null, { status });
		assert.equal(res.status, status);
		assert.equal(await res.text(), '');
	}
});
