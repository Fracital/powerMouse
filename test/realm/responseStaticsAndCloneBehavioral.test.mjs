import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w425-beh-'));
	const out = path.join(dir, 'web.mjs');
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

test('VirtualResponse validates status, null-body rules, clone(), and static helpers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 199 }),
			RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 600 }),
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

		const errResp = mod.VirtualResponse.error();
		assert.equal(errResp.type, 'error');
		assert.equal(errResp.status, 0);
		assert.equal(errResp.ok, false);

		assert.throws(
			() => mod.VirtualResponse.redirect('https://a.test/', 200),
			RangeError,
		);
		const redir = mod.VirtualResponse.redirect(
			new mod.VirtualURL('https://a.test/next'),
			307,
		);
		assert.equal(redir.status, 307);
		assert.equal(redir.ok, false);
		assert.equal(redir.headers.get('location'), 'https://a.test/next');

		const jsonResp = mod.VirtualResponse.json(
			{ hello: 'world' },
			{ status: 201 },
		);
		assert.equal(jsonResp.status, 201);
		assert.equal(jsonResp.ok, true);
		assert.ok(
			jsonResp.headers.get('content-type').includes('application/json'),
		);

		const cloned = jsonResp.clone();
		assert.deepEqual(await jsonResp.json(), { hello: 'world' });
		assert.equal(jsonResp.bodyUsed, true);
		assert.throws(() => jsonResp.clone(), TypeError);
		assert.deepEqual(await cloned.json(), { hello: 'world' });
	} finally {
		await cleanup();
	}
});
