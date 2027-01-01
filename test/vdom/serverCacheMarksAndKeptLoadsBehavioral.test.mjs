import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-cachemarks-keptloads-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export * from ${JSON.stringify(join(process.cwd(), 'src/server/cacheMarks.ts'))};`,
			`export * from ${JSON.stringify(join(process.cwd(), 'src/server/keptLoads.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('cacheMarks generates 64-hex secrets, distinct 16-char base64url marks per (site, controller), and renews cleanly (E982)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const {
			newCacheSecret,
			useCacheSecret,
			cacheMarkOf,
			keepCacheSecretWith,
			renewCacheSecret,
		} = mod;

		// Before any secret is configured, returns empty string
		assert.equal(cacheMarkOf('https://example.com'), '');

		const secret = newCacheSecret();
		assert.match(secret, /^[0-9a-f]{64}$/);
		useCacheSecret('not-a-valid-secret');
		assert.equal(cacheMarkOf('https://example.com'), '');

		useCacheSecret(secret);
		assert.equal(cacheMarkOf(null), '');

		const m1 = cacheMarkOf('https://example.com');
		const m2 = cacheMarkOf('https://example.com', 'sw-1');
		const m3 = cacheMarkOf('https://other.example');
		assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
		assert.match(m2, /^[A-Za-z0-9_-]{16}$/);
		assert.notEqual(m1, m2);
		assert.notEqual(m1, m3);
		assert.equal(cacheMarkOf('https://example.com'), m1);

		let saved = '';
		keepCacheSecretWith(async (next) => {
			saved = next;
		});
		await renewCacheSecret();
		assert.match(saved, /^[0-9a-f]{64}$/);
		assert.notEqual(saved, secret);
		assert.notEqual(cacheMarkOf('https://example.com'), m1);
	} finally {
		cleanup();
	}
});

test('keptLoads strips fragments, preserves FIFO delivery entries, and returns empty for unknown URLs (E982)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { noteKeptLoad, keptLoads } = mod;

		assert.deepEqual(keptLoads([]), []);
		assert.deepEqual(keptLoads(['https://example.com/a.js']), [[]]);

		noteKeptLoad('https://example.com/app.js#hash1', 'cache', undefined);
		noteKeptLoad('https://example.com/app.js#hash2', 'network', undefined);

		const [appEntries, missingEntries] = keptLoads([
			'https://example.com/app.js#ignored',
			'https://example.com/missing.js',
		]);
		assert.equal(appEntries.length, 2);
		assert.equal(appEntries[0][1], 'cache');
		assert.equal(appEntries[1][1], 'network');
		assert.ok(typeof appEntries[0][0] === 'number');
		assert.deepEqual(missingEntries, []);
	} finally {
		cleanup();
	}
});
