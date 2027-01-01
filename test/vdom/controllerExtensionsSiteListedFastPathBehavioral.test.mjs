import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function loadHelpers() {
	const { fastCanonicalHost, fastCanonicalOrigin } = await loadUrlShape();
	const src = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	const slStart = src.indexOf('function siteListed(');
	const slEnd = src.indexOf('\nfunction matchesFilterRegex(');
	const ruStart = src.indexOf('function restrictedURL(');
	const ruEnd = src.indexOf('\n/** a pattern that asks for every site');
	assert.ok(slStart >= 0 && slEnd > slStart, 'missing siteListed');
	assert.ok(ruStart >= 0 && ruEnd > ruStart, 'missing restrictedURL');
	const snippet = [
		`export ${src.slice(slStart, slEnd)}`,
		`export ${src.slice(ruStart, ruEnd)}`,
	].join('\n');
	const out = await esbuild.transform(snippet, {
		loader: 'ts',
		format: 'esm',
	});
	globalThis.__testExt = {
		fastCanonicalHost,
		fastCanonicalOrigin,
		STORE_SITE: 'chromewebstore.google.com',
		urlMatches: (pattern, url) =>
			pattern === 'https://*.example.com/*' && url.includes('.example.com/'),
	};
	try {
		const prelude = [
			'const { fastCanonicalHost, fastCanonicalOrigin, STORE_SITE, urlMatches } = globalThis.__testExt;',
		].join('\n');
		return await import(
			`data:text/javascript;base64,${Buffer.from(`${prelude}\n${out.code}`).toString('base64')}#${Math.random()}`
		);
	} finally {
		delete globalThis.__testExt;
	}
}

describe('src/controller/extensions siteListed and restrictedURL fast paths', () => {
	test('siteListed matches origin and pattern rules with URL fallback', async () => {
		const { siteListed } = await loadHelpers();
		const sites = ['https://example.com', 'https://*.example.com/*'];
		assert.equal(siteListed(sites, 'https://example.com/page'), true);
		assert.equal(siteListed(sites, 'https://EXAMPLE.COM/page'), true);
		assert.equal(siteListed(sites, 'https://sub.example.com/a'), true);
		assert.equal(siteListed(sites, 'https://other.org/a'), false);
		assert.equal(siteListed(sites, 'https://xn--/a'), false);
		assert.equal(siteListed(sites, 'not-a-url'), false);
	});

	test('restrictedURL matches web store, non-web schemes, punycode, and invalid URLs', async () => {
		const { restrictedURL } = await loadHelpers();
		assert.equal(restrictedURL('https://example.com/page'), false);
		assert.equal(restrictedURL('http://example.com/page'), false);
		assert.equal(restrictedURL('file:///tmp/test.html'), false);
		assert.equal(restrictedURL('ftp://files.example.com/'), false);
		assert.equal(
			restrictedURL('https://chromewebstore.google.com/detail/abc'),
			true,
		);
		assert.equal(
			restrictedURL('https://CHROMEWEBSTORE.GOOGLE.COM/detail/abc'),
			true,
		);
		assert.equal(restrictedURL('chrome://settings'), true);
		assert.equal(restrictedURL('https://xn--/a'), true);
		assert.equal(restrictedURL('not-a-url'), true);
	});
});
