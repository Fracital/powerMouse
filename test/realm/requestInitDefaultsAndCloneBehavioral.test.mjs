import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w537-beh-'));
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

test('VirtualRequest sets defaults, guards GET/HEAD body, inherits on copy, and clones cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualRequest(
			new mod.VirtualURL('/api', 'https://app.example/'),
			null,
		);
		assert.equal(def.url, 'https://app.example/api');
		assert.equal(def.method, 'GET');
		assert.equal(def.cache, 'default');
		assert.equal(def.credentials, 'same-origin');
		assert.equal(def.mode, 'cors');
		assert.equal(def.redirect, 'follow');
		assert.equal(def.referrer, 'about:client');
		assert.equal(def.duplex, 'half');
		assert.equal(def.signal, null);

		assert.throws(
			() => new mod.VirtualRequest('https://app.example/', { body: 'x' }),
			TypeError,
		);
		assert.throws(
			() =>
				new mod.VirtualRequest('https://app.example/', {
					method: 'HEAD',
					body: 'x',
				}),
			TypeError,
		);

		const ac = new AbortController();
		const r1 = new mod.VirtualRequest('https://app.example/submit', {
			method: 'post',
			body: 'payload',
			headers: { 'x-one': '1' },
			credentials: 'include',
			mode: 'same-origin',
			redirect: 'manual',
			integrity: 'sha256-abc',
			keepalive: true,
			signal: ac.signal,
		});
		assert.equal(r1.method, 'POST');
		assert.equal(r1.headers.get('content-type'), 'text/plain;charset=UTF-8');

		// Copy constructor inherits fields and allows selective overrides.
		const r2 = new mod.VirtualRequest(r1, {
			headers: { 'x-two': '2' },
			credentials: 'omit',
		});
		assert.equal(r2.url, r1.url);
		assert.equal(r2.method, 'POST');
		assert.equal(r2.credentials, 'omit');
		assert.equal(r2.mode, 'same-origin');
		assert.equal(r2.redirect, 'manual');
		assert.equal(r2.integrity, 'sha256-abc');
		assert.equal(r2.keepalive, true);
		assert.equal(r2.signal, ac.signal);
		assert.equal(r2.headers.get('x-one'), null);
		assert.equal(r2.headers.get('x-two'), '2');

		const cloned = r1.clone();
		cloned.headers.set('x-one', '99');
		assert.equal(r1.headers.get('x-one'), '1');

		assert.equal(await r1.text(), 'payload');
		assert.equal(r1.bodyUsed, true);
		assert.throws(() => r1.clone(), TypeError);
		assert.equal(await cloned.text(), 'payload');
	} finally {
		await cleanup();
	}
});
