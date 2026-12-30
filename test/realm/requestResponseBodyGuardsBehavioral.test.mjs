import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w364-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualResponse status guards, clone isolation, and bodyUsed enforcement', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		assert.throws(
			() => new wp.VirtualResponse('x', { status: 199 }),
			RangeError,
		);
		assert.throws(
			() => new wp.VirtualResponse('x', { status: 600 }),
			RangeError,
		);
		assert.throws(
			() => new wp.VirtualResponse('x', { status: 204 }),
			TypeError,
		);

		const empty204 = new wp.VirtualResponse(null, { status: 204 });
		assert.equal(empty204.status, 204);
		assert.equal(await empty204.text(), '');

		const res = new wp.VirtualResponse('{"n":7}', {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
		const copy = res.clone();
		assert.equal(res.bodyUsed, false);
		assert.deepEqual(await res.json(), { n: 7 });
		assert.equal(res.bodyUsed, true);
		await assert.rejects(() => res.text(), TypeError);
		assert.equal(await copy.text(), '{"n":7}');
		assert.throws(() => res.clone(), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualRequest GET/HEAD body guard, clone isolation, and bodyUsed', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		assert.throws(
			() => new wp.VirtualRequest('https://req.example', { body: 'nope' }),
			TypeError,
		);
		assert.throws(
			() =>
				new wp.VirtualRequest('https://req.example', {
					method: 'HEAD',
					body: 'nope',
				}),
			TypeError,
		);

		const req = new wp.VirtualRequest('https://req.example/post', {
			method: 'POST',
			body: 'payload',
		});
		const cloned = req.clone();
		assert.equal(await req.text(), 'payload');
		assert.equal(req.bodyUsed, true);
		await assert.rejects(() => req.arrayBuffer(), TypeError);
		assert.equal(await cloned.text(), 'payload');
	} finally {
		await cleanup();
	}
});
