import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadRealm() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w383-beh-'));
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

test('StompRealm hashContent and normalizeRewriterResult helpers', async () => {
	const { mod, cleanup } = await loadRealm();
	try {
		const h1 = mod.hashContent('hello');
		const h2 = mod.hashContent('hello');
		const h3 = mod.hashContent('world');
		assert.equal(typeof h1, 'string');
		assert.equal(h1, h2);
		assert.notEqual(h1, h3);

		assert.deepEqual(mod.normalizeRewriterResult('var x = 1;'), {
			code: 'var x = 1;',
		});
		assert.deepEqual(
			mod.normalizeRewriterResult({ code: 'var y = 2;', warnings: ['w'] }),
			{ code: 'var y = 2;', warnings: ['w'] },
		);
	} finally {
		await cleanup();
	}
});

test('StompRealm isolates globals across realms and disposes cleanly', async () => {
	const { mod, cleanup } = await loadRealm();
	try {
		const r1 = new mod.StompRealm({ origin: 'https://r1.example' });
		const r2 = new mod.StompRealm({ origin: 'https://r2.example' });

		assert.equal(r1.evaluate('var shared = 100; shared + 1;'), 101);
		assert.equal(r2.evaluate('typeof shared;'), 'undefined');
		assert.equal(r2.evaluate('var shared = 200; shared;'), 200);
		assert.equal(r1.evaluate('shared;'), 100);

		r1.dispose();
		r2.dispose();
	} finally {
		await cleanup();
	}
});
