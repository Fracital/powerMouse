import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const outDir = join(
		tmpdir(),
		`stomp-urlshape-idna-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'urlShape.mjs');
	await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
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

test('fastCanonicalHost and fastCanonicalOrigin defer xn-- punycode labels to URL ToASCII validation (E1198)', async () => {
	const { mod, cleanup } = await loadUrlShape();
	try {
		const { fastCanonicalHost, fastCanonicalOrigin } = mod;

		// Invalid IDNA URLs that throw in new URL() must return null from fast path
		for (const bad of [
			'https://xn--/a',
			'https://xn--9999999999999999999999999.com/',
			'http://sub.xn--/path',
			'https://xn--bcher-kva.example/',
		]) {
			assert.equal(
				fastCanonicalHost(bad),
				null,
				`host should fall back: ${bad}`,
			);
			assert.equal(
				fastCanonicalOrigin(bad),
				null,
				`origin should fall back: ${bad}`,
			);
		}

		// Canonical non-punycode URLs still hit fast path
		assert.equal(fastCanonicalHost('https://example.com/a'), 'example.com');
		assert.equal(
			fastCanonicalOrigin('https://example.com/a'),
			'https://example.com',
		);
		assert.equal(
			fastCanonicalHost('https://example.com/xn--in-path'),
			'example.com',
		);
		assert.equal(
			fastCanonicalOrigin('https://example.com/xn--in-path'),
			'https://example.com',
		);
	} finally {
		cleanup();
	}
});
