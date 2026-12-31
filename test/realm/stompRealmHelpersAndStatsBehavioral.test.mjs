import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w521-beh-'));
	const out = path.join(dir, 'realm.mjs');
	await build({
		entryPoints: ['src/realm/StompRealm.ts'],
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

test('StompRealm helpers normalizeRewriterResult, hashContent, and tryGetNodeVM behave deterministically', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.deepEqual(mod.normalizeRewriterResult('return 1;'), {
			code: 'return 1;',
		});
		const obj = { code: 'return 2;', prelowered: true };
		assert.equal(mod.normalizeRewriterResult(obj), obj);

		const hEmpty = mod.hashContent('');
		assert.match(hEmpty, /^[0-9a-f]{16}$/);
		assert.equal(mod.hashContent('hello'), mod.hashContent('hello'));
		assert.notEqual(mod.hashContent('hello'), mod.hashContent('hellp'));
		// High-byte UTF-16 code units must affect the hash.
		assert.notEqual(mod.hashContent('\u0041'), mod.hashContent('\u0141'));

		const vmMod = mod.tryGetNodeVM();
		assert.ok(vmMod);
		assert.equal(typeof vmMod.createContext, 'function');
		assert.equal(typeof vmMod.Script, 'function');
	} finally {
		await cleanup();
	}
});

test('StompRealm tracks evaluate cache hits/misses, enforces maxCacheEntries, and guards dispose', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const realm = new mod.StompRealm({
			id: 'w521-realm',
			url: 'https://app.example/',
			maxCacheEntries: 2,
		});

		assert.equal(realm.evaluate('1 + 1'), 2);
		assert.equal(realm.evaluate('1 + 1'), 2);
		let s = realm.stats();
		assert.equal(s.id, 'w521-realm');
		assert.equal(s.disposed, false);
		assert.equal(s.evaluations, 2);
		assert.equal(s.cacheMisses, 1);
		assert.equal(s.cacheHits, 1);
		assert.equal(s.l1CacheSize, 1);

		// Adding two more distinct scripts evicts down to maxCacheEntries (2).
		assert.equal(realm.evaluate('2 + 2'), 4);
		assert.equal(realm.evaluate('3 + 3'), 6);
		s = realm.stats();
		assert.equal(s.evaluations, 4);
		assert.equal(s.cacheMisses, 3);
		assert.ok(s.cacheSize <= 2);
		assert.ok(s.l1CacheSize <= 2);

		realm.dispose();
		realm.dispose();
		assert.equal(realm.stats().disposed, true);
		assert.throws(() => realm.evaluate('1 + 1'), /disposed/);
	} finally {
		await cleanup();
	}
});
