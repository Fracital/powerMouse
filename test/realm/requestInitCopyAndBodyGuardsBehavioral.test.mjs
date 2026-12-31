import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w491-beh-'));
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

test('VirtualRequest validates methods/body, copies from base request, and guards clone after read', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const url = new mod.VirtualURL('https://api.example/items');
		const def = new mod.VirtualRequest(url, null);
		assert.equal(def.url, 'https://api.example/items');
		assert.equal(def.method, 'GET');
		assert.equal(def.mode, 'cors');
		assert.equal(def.credentials, 'same-origin');
		assert.equal(def.referrer, 'about:client');

		assert.throws(
			() => new mod.VirtualRequest(url, { method: 'GET', body: 'x' }),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualRequest(url, { method: 'HEAD', body: 'x' }),
			TypeError,
		);

		const ac = new AbortController();
		const req = new mod.VirtualRequest(url, {
			method: 'post',
			body: 'hello=1',
			headers: { 'x-test': '1' },
			credentials: 'include',
			mode: 'same-origin',
			signal: ac.signal,
		});
		assert.equal(req.method, 'POST');
		assert.equal(req.headers.get('content-type'), 'text/plain;charset=UTF-8');

		const cloned = req.clone();
		assert.equal(cloned.method, 'POST');
		assert.equal(cloned.credentials, 'include');
		assert.equal(cloned.mode, 'same-origin');
		assert.equal(cloned.signal, ac.signal);
		assert.equal(cloned.headers.get('x-test'), '1');

		assert.equal(await req.text(), 'hello=1');
		assert.equal(req.bodyUsed, true);
		assert.throws(() => req.clone(), TypeError);
		assert.equal(await cloned.text(), 'hello=1');
	} finally {
		await cleanup();
	}
});
