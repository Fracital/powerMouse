import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w589-beh-'));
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

test('VirtualStorage coerces keys/values, bounds key(), and returns null-prototype snapshots', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const s = new mod.VirtualStorage();
		assert.equal(s.length, 0);
		assert.equal(s.getItem('missing'), null);
		assert.equal(s.key(0), null);

		s.setItem('__proto__', 'safe');
		s.setItem(123, 456);
		assert.equal(s.length, 2);
		assert.equal(s.getItem('123'), '456');
		assert.equal(s.key(0), '__proto__');
		assert.equal(s.key(1), '123');
		assert.equal(s.key(-1), null);
		assert.equal(s.key(NaN), null);
		assert.equal(s.key(Infinity), null);
		assert.equal(s.key(2), null);

		const snap = s.snapshot();
		assert.equal(Object.getPrototypeOf(snap), null);
		assert.equal(snap['__proto__'], 'safe');
		assert.equal(snap['123'], '456');

		s.removeItem('123');
		assert.equal(s.length, 1);
		s.clear();
		assert.equal(s.length, 0);
	} finally {
		await cleanup();
	}
});

test('parseCSPHeader lowercases directives, preserves first duplicate, and handles whitespace and __proto__', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const parsed = mod.parseCSPHeader(
			" ; DEFAULT-SRC \t 'self'\nhttps://cdn.example ; default-src 'none' ; upgrade-insecure-requests ; __proto__ 'none' ; ",
		);
		assert.equal(Object.getPrototypeOf(parsed), null);
		assert.deepEqual(parsed['default-src'], ["'self'", 'https://cdn.example']);
		assert.deepEqual(parsed['upgrade-insecure-requests'], []);
		assert.deepEqual(parsed['__proto__'], ["'none'"]);
	} finally {
		await cleanup();
	}
});
