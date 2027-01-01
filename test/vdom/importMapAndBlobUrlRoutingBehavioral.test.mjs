import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-importmap-blob-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	const { writeFileSync } = await import('node:fs');
	writeFileSync(
		entry,
		[
			`export { rewriteImportMap } from ${JSON.stringify(join(process.cwd(), 'src/importMap.ts'))};`,
			`export { default as StompURL } from ${JSON.stringify(join(process.cwd(), 'src/StompURL.ts'))};`,
			`export { Base64Codec } from ${JSON.stringify(join(process.cwd(), 'src/Codecs.ts'))};`,
			`export { setBlobOrigins, proxyBlobURL, pageBlobURL, proxyBlobUUID } from ${JSON.stringify(join(process.cwd(), 'src/routeURL.ts'))};`,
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

test('rewriteImportMap routes module imports, prefix maps, scopes, skips mismatches, and is idempotent (E913)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { rewriteImportMap, StompURL, Base64Codec } = mod;
		const config = {
			directory: '/stomp/tab1/',
			scope: '/stomp/',
			codec: new Base64Codec(),
		};
		const docUrl = new StompURL(
			'https://example.com/app/index.html',
			config.codec,
			config.directory,
		);

		const input = JSON.stringify({
			imports: {
				lodash: 'https://cdn.example.com/lodash.js',
				'react-dom/': 'https://esm.sh/react-dom/',
				'bad/': 'https://esm.sh/no-trailing-slash',
				exact: 'https://esm.sh/trailing/',
			},
			scopes: {
				'/vendor/': {
					util: './util.js',
				},
			},
			integrity: {
				'https://cdn.example.com/lodash.js': 'sha384-original',
			},
		});

		const first = rewriteImportMap(input, docUrl, config);
		const parsed = JSON.parse(first);

		assert.ok(parsed.imports.lodash.startsWith('/stomp/tab1/js:'));
		assert.ok(parsed.imports['react-dom/'].startsWith('/stomp/tab1/modmap/'));
		assert.ok(parsed.imports['react-dom/'].endsWith('/'));
		assert.equal(parsed.imports['bad/'], 'https://esm.sh/no-trailing-slash');
		assert.equal(parsed.imports.exact, 'https://esm.sh/trailing/');
		assert.ok(parsed.scopes['/vendor/'].util.startsWith('/stomp/tab1/js:'));
		assert.equal(
			parsed.integrity['https://cdn.example.com/lodash.js'],
			'sha384-original',
		);

		// Second pass must be idempotent
		assert.equal(rewriteImportMap(first, docUrl, config), first);

		// Invalid JSON and non-object JSON stay untouched
		assert.equal(rewriteImportMap('{invalid', docUrl, config), '{invalid');
		assert.equal(rewriteImportMap('null', docUrl, config), 'null');
	} finally {
		cleanup();
	}
});

test('routeURL proxyBlobURL/pageBlobURL maps origins, ignores foreign blobs, and self-inverts flipUUID (E914)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { setBlobOrigins, proxyBlobURL, pageBlobURL, proxyBlobUUID } = mod;

		// Cross-origin page vs proxy
		setBlobOrigins('https://site.example', 'https://proxy.local');
		const siteBlob =
			'blob:https://site.example/550e8400-e29b-41d4-a716-446655440000';
		const proxied = proxyBlobURL(siteBlob);
		assert.equal(
			proxied,
			'blob:https://proxy.local/550e8400-e29b-41d4-a716-446655440000',
		);
		assert.equal(pageBlobURL(proxied), siteBlob);

		// Foreign origin blob stays untouched
		const foreign =
			'blob:https://other.example/550e8400-e29b-41d4-a716-446655440000';
		assert.equal(proxyBlobURL(foreign), foreign);
		assert.equal(pageBlobURL(foreign), foreign);

		// Same-origin proxy-ception flips UUID self-inversely while keeping version 4 and variant bits
		setBlobOrigins('https://proxy.local', 'https://proxy.local', 'secret-key');
		const uuid = '550e8400-e29b-41d4-a716-446655440000';
		const sameOriginBlob = `blob:https://proxy.local/${uuid}`;
		const flipped = proxyBlobURL(sameOriginBlob);
		assert.notEqual(flipped, sameOriginBlob);
		assert.equal(pageBlobURL(flipped), sameOriginBlob);

		const flippedUuid = proxyBlobUUID(
			uuid,
			'https://proxy.local',
			'https://proxy.local',
			'secret-key',
		);
		assert.equal(flippedUuid[14], '4');
		assert.ok(['8', '9', 'a', 'b'].includes(flippedUuid[19]));
		assert.equal(
			proxyBlobUUID(
				flippedUuid,
				'https://proxy.local',
				'https://proxy.local',
				'secret-key',
			),
			uuid,
		);
	} finally {
		cleanup();
	}
});
