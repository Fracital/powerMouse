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
					VirtualResponse,
					VirtualRequest,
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

test('VirtualResponse.redirect accepts 301/302/303/307/308 and rejects non-redirect statuses with RangeError', async () => {
	const { VirtualResponse } = await loadWebPlatform();

	for (const status of [301, 302, 303, 307, 308]) {
		const res = VirtualResponse.redirect('https://example.test/next', status);
		assert.equal(res.status, status);
		assert.equal(res.headers.get('location'), 'https://example.test/next');
	}

	// Default status is 302.
	const def = VirtualResponse.redirect('https://example.test/default');
	assert.equal(def.status, 302);
	assert.equal(def.headers.get('location'), 'https://example.test/default');

	for (const bad of [200, 300, 304, 404]) {
		assert.throws(
			() => VirtualResponse.redirect('https://example.test/bad', bad),
			RangeError,
			`status ${bad}`,
		);
	}
});

test('VirtualResponse preserves explicit Content-Type, handles null-body statuses, json(), and bytes()', async () => {
	const { VirtualResponse, VirtualRequest } = await loadWebPlatform();

	const explicit = new VirtualResponse('{"ok":true}', {
		headers: { 'content-type': 'application/json' },
	});
	assert.equal(explicit.headers.get('content-type'), 'application/json');
	assert.deepEqual(await explicit.json(), { ok: true });

	for (const status of [204, 205, 304]) {
		const empty = new VirtualResponse(null, { status });
		assert.equal(empty.status, status);
		assert.equal(await empty.text(), '');
	}

	const j = VirtualResponse.json(
		{ count: 3 },
		{ status: 201, headers: { 'x-tag': 'v1' } },
	);
	assert.equal(j.status, 201);
	assert.equal(j.headers.get('x-tag'), 'v1');
	assert.deepEqual(await j.json(), { count: 3 });

	assert.throws(() => VirtualResponse.json(undefined), TypeError);
	const circ = {};
	circ.self = circ;
	assert.throws(() => VirtualResponse.json(circ), TypeError);

	// bytes() on both VirtualResponse and VirtualRequest.
	const resBytes = await new VirtualResponse('abc').bytes();
	assert.deepEqual([...resBytes], [97, 98, 99]);

	const reqBytes = await new VirtualRequest('https://example.test/up', {
		method: 'POST',
		body: 'abc',
	}).bytes();
	assert.deepEqual([...reqBytes], [97, 98, 99]);
});
