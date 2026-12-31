import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w492-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualResponse enforces status/body guards, statics, and clone after read', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualResponse(null, { status: 199 }),
			RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse(null, { status: 600 }),
			RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 204 }),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 304 }),
			TypeError,
		);

		const errRes = mod.VirtualResponse.error();
		assert.equal(errRes.type, 'error');
		assert.equal(errRes.status, 0);
		assert.equal(errRes.ok, false);

		assert.throws(
			() => mod.VirtualResponse.redirect('https://a.example', 200),
			RangeError,
		);
		const redir = mod.VirtualResponse.redirect(
			new mod.VirtualURL('https://a.example/next'),
			307,
		);
		assert.equal(redir.status, 307);
		assert.equal(redir.headers.get('location'), 'https://a.example/next');

		assert.throws(() => mod.VirtualResponse.json(undefined), TypeError);
		const jsonRes = mod.VirtualResponse.json({ ok: true }, null);
		assert.equal(jsonRes.status, 200);
		assert.equal(jsonRes.ok, true);
		assert.equal(jsonRes.headers.get('content-type'), 'application/json');

		const cloned = jsonRes.clone();
		assert.deepEqual(await jsonRes.json(), { ok: true });
		assert.equal(jsonRes.bodyUsed, true);
		assert.throws(() => jsonRes.clone(), TypeError);
		assert.deepEqual(await cloned.json(), { ok: true });
	} finally {
		await cleanup();
	}
});
