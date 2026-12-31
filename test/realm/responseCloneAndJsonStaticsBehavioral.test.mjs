import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w536-beh-'));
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

test('VirtualResponse validates status/null-body, clones independently, and implements error/redirect/json statics', async () => {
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
			() => new mod.VirtualResponse(null, { status: 200.5 }),
			RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('hi', { status: 204 }),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('hi', { status: 304 }),
			TypeError,
		);

		const res = new mod.VirtualResponse('hello', {
			status: 201,
			statusText: 'Created',
			url: 'https://app.example/item',
			redirected: true,
			headers: { 'x-a': '1' },
		});
		assert.equal(res.ok, true);
		assert.equal(res.headers.get('content-type'), 'text/plain;charset=UTF-8');

		const cloned = res.clone();
		cloned.headers.set('x-a', '2');
		assert.equal(res.headers.get('x-a'), '1');
		assert.equal(cloned.status, 201);
		assert.equal(cloned.url, 'https://app.example/item');
		assert.equal(cloned.redirected, true);

		assert.equal(await res.text(), 'hello');
		assert.equal(res.bodyUsed, true);
		assert.throws(() => res.clone(), TypeError);
		assert.equal(await cloned.text(), 'hello');

		const err = mod.VirtualResponse.error();
		assert.equal(err.type, 'error');
		assert.equal(err.status, 0);
		assert.equal(err.ok, false);

		const redir = mod.VirtualResponse.redirect(
			new mod.VirtualURL('/next', 'https://app.example/'),
			307,
		);
		assert.equal(redir.status, 307);
		assert.equal(redir.headers.get('location'), 'https://app.example/next');
		assert.throws(() => mod.VirtualResponse.redirect('/x', 200), RangeError);
		assert.throws(
			() => mod.VirtualResponse.redirect('/x', Number.NaN),
			RangeError,
		);

		assert.throws(() => mod.VirtualResponse.json(undefined), TypeError);
		const j = mod.VirtualResponse.json({ n: 42 });
		assert.equal(j.headers.get('content-type'), 'application/json');
		assert.deepEqual(await j.json(), { n: 42 });

		const jCustom = mod.VirtualResponse.json(
			{ ok: true },
			{ headers: { 'content-type': 'application/vnd.test+json' } },
		);
		assert.equal(
			jCustom.headers.get('content-type'),
			'application/vnd.test+json',
		);
	} finally {
		await cleanup();
	}
});
