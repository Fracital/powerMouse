import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w426-beh-'));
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

test('VirtualRequest validates GET/HEAD body, supports copy overrides, and clones cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() =>
				new mod.VirtualRequest('https://a.test/', { method: 'GET', body: 'x' }),
			TypeError,
		);
		assert.throws(
			() =>
				new mod.VirtualRequest('https://a.test/', {
					method: 'head',
					body: 'x',
				}),
			TypeError,
		);

		const req = new mod.VirtualRequest(
			new mod.VirtualURL('https://a.test/submit'),
			{
				method: 'post',
				headers: { 'x-token': 'abc' },
				body: 'hello',
				credentials: 'include',
			},
		);
		assert.equal(req.url, 'https://a.test/submit');
		assert.equal(req.method, 'POST');
		assert.equal(req.credentials, 'include');
		assert.equal(req.headers.get('x-token'), 'abc');

		const derived = new mod.VirtualRequest(req, { method: 'PUT' });
		assert.equal(derived.url, 'https://a.test/submit');
		assert.equal(derived.method, 'PUT');
		assert.equal(derived.headers.get('x-token'), 'abc');
		assert.equal(await derived.text(), 'hello');

		const cloned = req.clone();
		assert.equal(await req.text(), 'hello');
		assert.equal(req.bodyUsed, true);
		assert.throws(() => req.clone(), TypeError);
		assert.equal(await cloned.text(), 'hello');
	} finally {
		await cleanup();
	}
});
