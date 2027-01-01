import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { rewriteImportMap } = await loadModule('src/importMap.ts');
const { isLocalURL, cssURLValue, serializeCSSURL } =
	await loadModule('src/cssURL.ts');
const { default: StompURL } = await loadModule('src/StompURL.ts');

describe('src/cssURL', () => {
	test('isLocalURL, cssURLValue, and serializeCSSURL escape quotes, controls, NUL, and hex escapes', () => {
		assert.equal(isLocalURL('#grad'), true);
		assert.equal(isLocalURL('a.png'), false);

		assert.equal(cssURLValue('a"b\\c\nd\0'), 'url("a\\"b\\\\c\\a d\uFFFD")');
		assert.equal(serializeCSSURL("url('img/a.png')"), 'url("img/a.png")');
		assert.equal(serializeCSSURL('url(\\61 .png)'), 'url("a.png")');
		assert.equal(serializeCSSURL('url(\\0 .png)'), 'url("\uFFFD.png")');
		assert.equal(serializeCSSURL('url(\\d800 .png)'), 'url("\uFFFD.png")');
		assert.equal(serializeCSSURL('not-a-url'), 'not-a-url');
	});
});

describe('src/importMap rewriteImportMap', () => {
	test('routes imports, prefix modmap, and scopes idempotently and leaves invalid JSON alone', () => {
		const codec = {
			encode: (s) => Buffer.from(s).toString('base64url'),
			decode: (s) => Buffer.from(s, 'base64url').toString('utf8'),
		};
		const config = {
			directory: '/stomp/k1/',
			codec,
			loglevel: 0,
		};
		const base = new StompURL(
			'https://app.example/index.html',
			codec,
			'/stomp/k1/',
		);
		const raw = JSON.stringify({
			imports: {
				pkg: 'https://cdn.example/pkg.js',
				'pkg/': 'https://cdn.example/pkg/',
				mismatch: 'https://cdn.example/dir/',
			},
			scopes: {
				'/sub/': {
					util: './util.js',
				},
			},
		});

		const once = rewriteImportMap(raw, base, config);
		const parsed = JSON.parse(once);
		assert.match(parsed.imports.pkg, /^\/stomp\/k1\/js:/);
		assert.match(parsed.imports['pkg/'], /^\/stomp\/k1\/modmap\/.+\/$/);
		assert.equal(parsed.imports.mismatch, 'https://cdn.example/dir/');
		assert.match(parsed.scopes['/sub/'].util, /^\/stomp\/k1\/js:/);

		// Second pass must be idempotent.
		assert.equal(rewriteImportMap(once, base, config), once);

		// Invalid JSON is returned unchanged.
		assert.equal(rewriteImportMap('{bad json', base, config), '{bad json');
	});
});
