import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w513-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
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

test('VirtualStorage handles key bounds, coercion, and null-prototype snapshot', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const store = new mod.VirtualStorage();
		assert.equal(store.length, 0);
		assert.equal(store.key(0), null);
		assert.equal(store.getItem('missing'), null);

		store.setItem('a', 1);
		store.setItem('__proto__', 'safe');
		assert.equal(store.length, 2);
		assert.equal(store.key(0.9), 'a');
		assert.equal(store.key(1), '__proto__');
		assert.equal(store.key(-1), null);
		assert.equal(store.key(2), null);
		assert.equal(store.key(NaN), null);
		assert.equal(store.getItem('a'), '1');

		const snap = store.snapshot();
		assert.equal(Object.getPrototypeOf(snap), null);
		assert.equal(snap.a, '1');
		assert.equal(snap.__proto__, 'safe');

		store.removeItem('a');
		assert.equal(store.length, 1);
		assert.equal(store.getItem('a'), null);

		store.clear();
		assert.equal(store.length, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualCookieJar rejects public suffix Domain and matches path boundaries', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const jar = new mod.VirtualCookieJar();
		const uk = new URL('https://app.co.uk/docs/page');
		jar.setCookie('ps=1; Domain=co.uk', uk, true);
		jar.setCookie('ok=2; Domain=app.co.uk; Path=/docs', uk, true);
		jar.setCookie('root=3; Path=/', uk, true);

		assert.equal(
			jar.getCookieHeader(new URL('https://other.co.uk/docs/page')),
			'',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://app.co.uk/docs/page')),
			'ok=2; root=3',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://app.co.uk/docs2')),
			'root=3',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://sub.app.co.uk/docs/a')),
			'ok=2; root=3',
		);
	} finally {
		await cleanup();
	}
});
