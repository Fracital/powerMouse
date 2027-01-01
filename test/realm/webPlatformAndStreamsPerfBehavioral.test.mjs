import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1025-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	const scOut = path.join(dir, 'sc.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
	]);
	const [wp, sc] = await Promise.all([
		import(pathToFileURL(wpOut).href),
		import(pathToFileURL(scOut).href),
	]);
	return { dir, wp, sc };
}

test('VirtualHeaders array fast path, iterable fallback, getSetCookie copy, and URLSearchParams toString', async () => {
	const { dir, wp, sc } = await loadModules();
	try {
		const h = new wp.VirtualHeaders([
			['Content-Type', 'application/json'],
			['Set-Cookie', 'a=1'],
			['Set-Cookie', 'b=2'],
		]);
		assert.equal(h.get('content-type'), 'application/json');
		const scList = h.getSetCookie();
		assert.deepEqual(scList, ['a=1', 'b=2']);
		scList.push('c=3');
		assert.deepEqual(h.getSetCookie(), ['a=1', 'b=2']);

		function* genPairs() {
			yield new Set(['x-a', '1']);
		}
		const hGen = new wp.VirtualHeaders(genPairs());
		assert.equal(hGen.get('x-a'), '1');

		assert.throws(() => new wp.VirtualHeaders([['only-one']]), TypeError);
		assert.throws(
			() => new wp.VirtualHeaders([new Set(['only-one'])]),
			TypeError,
		);

		const emptyParams = new wp.VirtualURLSearchParams();
		assert.equal(emptyParams.toString(), '');

		const params = new wp.VirtualURLSearchParams([
			['a', '1'],
			['b', 'hello world'],
			['c', 'x&y=z'],
		]);
		assert.equal(params.toString(), 'a=1&b=hello+world&c=x%26y%3Dz');

		// Confirm VirtualReadableStream + VirtualTransformStream round-trip cleanly.
		const rs = new sc.VirtualReadableStream({
			start(controller) {
				controller.enqueue(1);
				controller.enqueue(2);
				controller.close();
			},
		});
		const ts = new sc.VirtualTransformStream({
			transform(chunk, controller) {
				controller.enqueue(chunk * 10);
			},
		});
		const reader = rs.pipeThrough(ts).getReader();
		assert.deepEqual((await reader.read()).value, 10);
		assert.deepEqual((await reader.read()).value, 20);
		assert.equal((await reader.read()).done, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
