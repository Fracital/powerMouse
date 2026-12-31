import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name, platform = 'neutral') {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform,
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server tldtsPart: lazily delegates getDomain and getPublicSuffix to tldts', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/tldtsPart.ts',
		'tldtsPart',
		'node',
	);
	try {
		assert.equal(mod.getDomain('https://a.b.example.com/path'), 'example.com');
		assert.equal(mod.getDomain('https://sub.site.co.uk/'), 'site.co.uk');
		assert.equal(mod.getDomain('http://localhost:8080/'), null);
		assert.equal(mod.getPublicSuffix('https://a.b.example.com/'), 'com');
		assert.equal(mod.getPublicSuffix('https://sub.site.co.uk/'), 'co.uk');
	} finally {
		cleanup();
	}
});

test('server extensions webstore: isStoreURL edge cases', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/webstore.ts',
		'isStoreUrlEdge',
	);
	try {
		assert.equal(mod.STORE_HOST, 'chromewebstore.google.com');
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com/detail/abc'),
			true,
		);
		assert.equal(
			mod.isStoreURL('  HTTPS://CHROMEWEBSTORE.GOOGLE.COM/detail/abc'),
			true,
		);
		assert.equal(
			mod.isStoreURL('http://chromewebstore.google.com/detail/abc'),
			false,
		);
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com:8443/detail/abc'),
			false,
		);
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com@evil.example/'),
			false,
		);
		assert.equal(
			mod.isStoreURL('https://user@chromewebstore.google.com/detail/abc'),
			true,
		);
		assert.equal(mod.isStoreURL('https://short.test'), false);
		assert.equal(
			mod.isStoreURL('https://not a url chromewebstore.google.com'),
			false,
		);
	} finally {
		cleanup();
	}
});
