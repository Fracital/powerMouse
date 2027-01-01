import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadImportMap() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { rewriteImportMap, routeModulePrefix } from './src/importMap.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { Base64Codec } from './src/Codecs.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('rewriteImportMap returns invalid and non-object JSON unchanged', async () => {
	const { rewriteImportMap, StompURL, Base64Codec } = await loadImportMap();
	const codec = new Base64Codec();
	const base = new StompURL('https://example.test/app/', codec, '/stomp/abc/');
	const config = { directory: '/stomp/abc/', codec: 'base64' };

	assert.equal(rewriteImportMap('{bad json', base, config), '{bad json');
	assert.equal(rewriteImportMap('"str"', base, config), '"str"');
	assert.equal(rewriteImportMap('42', base, config), '42');
	assert.equal(rewriteImportMap('null', base, config), 'null');
	assert.equal(rewriteImportMap('true', base, config), 'true');
});

test('rewriteImportMap rewrites imports, prefix targets, and scopes idempotently while keeping integrity', async () => {
	const { rewriteImportMap, routeModulePrefix, StompURL, Base64Codec } =
		await loadImportMap();
	const codec = new Base64Codec();
	const base = new StompURL(
		'https://example.test/app/index.html',
		codec,
		'/stomp/abc/',
	);
	const config = { directory: '/stomp/abc/', codec: 'base64' };

	const input = JSON.stringify({
		imports: {
			react: 'https://cdn.example/react.mjs',
			'react-dom/': 'https://cdn.example/react-dom/',
			'mismatch/': 'https://cdn.example/no-slash.mjs',
			rel: './local.mjs',
			nonStr: 123,
		},
		scopes: {
			'/vendor/': {
				util: 'https://cdn.example/util.mjs',
				'pkg/': 'https://cdn.example/pkg/',
			},
		},
		integrity: {
			'https://cdn.example/react.mjs': 'sha256-abc',
		},
	});

	const once = rewriteImportMap(input, base, config);
	const parsed = JSON.parse(once);

	assert.ok(parsed.imports.react.startsWith('/stomp/abc/js:'));
	assert.equal(
		parsed.imports['react-dom/'],
		routeModulePrefix(new URL('https://cdn.example/react-dom/'), base),
	);
	assert.ok(parsed.imports['react-dom/'].endsWith('/'));
	assert.equal(parsed.imports['mismatch/'], 'https://cdn.example/no-slash.mjs');
	assert.ok(parsed.imports.rel.startsWith('/stomp/abc/js:'));
	assert.equal(parsed.imports.nonStr, 123);

	assert.ok(parsed.scopes['/vendor/'].util.startsWith('/stomp/abc/js:'));
	assert.ok(parsed.scopes['/vendor/']['pkg/'].startsWith('/stomp/abc/modmap/'));
	assert.deepEqual(parsed.integrity, {
		'https://cdn.example/react.mjs': 'sha256-abc',
	});

	// Second pass must be idempotent.
	assert.equal(rewriteImportMap(once, base, config), once);
});
