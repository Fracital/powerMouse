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
					VirtualHeaders,
					VirtualRequest,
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

test('VirtualHeaders matches Fetch spec on sorting, forEach, copy isolation, set overwrite, and tuple validation', async () => {
	const { VirtualHeaders } = await loadWebPlatform();
	const h = new VirtualHeaders([
		['X-Beta', '  2  '],
		['X-Alpha', '1'],
	]);
	h.append('x-beta', '3');

	assert.deepEqual(
		[...h.entries()],
		[
			['x-alpha', '1'],
			['x-beta', '2, 3'],
		],
	);

	// forEach receives (value, name, headers) with thisArg.
	const ctx = { tag: 'ctx' };
	const seen = [];
	h.forEach(function (val, key, self) {
		seen.push([this.tag, key, val, self === h]);
	}, ctx);
	assert.deepEqual(seen, [
		['ctx', 'x-alpha', '1', true],
		['ctx', 'x-beta', '2, 3', true],
	]);

	// Copy constructor isolates mutations.
	const copy = new VirtualHeaders(h);
	copy.set('x-beta', 'only');
	assert.equal(copy.get('x-beta'), 'only');
	assert.equal(h.get('x-beta'), '2, 3');

	// Invalid tuple lengths throw TypeError.
	assert.throws(() => new VirtualHeaders([['only-one']]), TypeError);
	assert.throws(() => new VirtualHeaders([['a', 'b', 'c']]), TypeError);
});

test('VirtualResponse and VirtualRequest enforce body locking, HEAD body, status range, and error()', async () => {
	const { VirtualRequest, VirtualResponse } = await loadWebPlatform();

	// Double body read rejects with TypeError; clone after read throws TypeError.
	const r = new VirtualResponse('hello');
	assert.equal(await r.text(), 'hello');
	await assert.rejects(() => r.text(), TypeError);
	assert.throws(() => r.clone(), TypeError);

	// Null body reads as empty string.
	const empty = new VirtualResponse(null);
	assert.equal(await empty.text(), '');

	// Status outside [200, 599] throws RangeError.
	assert.throws(() => new VirtualResponse('x', { status: 99 }), RangeError);
	assert.throws(() => new VirtualResponse('x', { status: 600 }), RangeError);

	// Response.error() produces type 'error' with status 0.
	const errRes = VirtualResponse.error();
	assert.equal(errRes.type, 'error');
	assert.equal(errRes.status, 0);

	// HEAD request with a body throws TypeError.
	assert.throws(
		() =>
			new VirtualRequest('https://example.test/', {
				method: 'HEAD',
				body: 'nope',
			}),
		TypeError,
	);
});
