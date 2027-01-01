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

const fh = await loadModule('src/server/filterHeaders.ts');
const { matchAdSdkShim } = await loadModule('src/server/adSdkShims.ts');
const inline = await loadModule('src/server/inline.ts');
const errorPage = await loadModule('src/server/errorPage.ts');
const { default: StompURL } = await loadModule('src/StompURL.ts');

describe('src/server/filterHeaders', () => {
	test('strips CSP/Set-Cookie/HSTS, keeps last valid Content-Type, and routes Location only on redirects', () => {
		const codec = {
			encode: (s) => Buffer.from(s).toString('base64url'),
			decode: (s) => Buffer.from(s, 'base64url').toString('utf8'),
		};
		const url = new StompURL('https://app.example/a', codec, '/stomp/k1/');
		const raw = new Headers([
			['content-security-policy', "default-src 'none'"],
			['set-cookie', 'a=1'],
			['strict-transport-security', 'max-age=3600'],
			['content-type', 'text/plain, text/html; charset=utf-8'],
			['location', '/next'],
		]);

		const res302 = fh.filterResponseHeaders(
			raw,
			302,
			url,
			(target) => `/routed/${target.url.href}`,
		);
		assert.equal(res302.has('content-security-policy'), false);
		assert.equal(res302.has('set-cookie'), false);
		assert.equal(res302.has('strict-transport-security'), false);
		assert.equal(res302.get('content-type'), 'text/html; charset=utf-8');
		assert.equal(res302.get('location'), '/routed/https://app.example/next');

		const res200 = fh.filterResponseHeaders(
			raw,
			200,
			url,
			(target) => `/routed/${target.url.href}`,
		);
		assert.equal(res200.get('location'), '/next');
	});
});

describe('src/server/adSdkShims', () => {
	test('matches GPT, AdSense, apstag, and prebid URLs and returns null for others', () => {
		assert.ok(
			matchAdSdkShim(
				new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
			),
		);
		assert.ok(
			matchAdSdkShim(
				new URL(
					'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
				),
			),
		);
		assert.ok(
			matchAdSdkShim(new URL('https://c.amazon-adsystem.com/aax2/apstag.js')),
		);
		assert.ok(matchAdSdkShim(new URL('https://cdn.prebid.org/prebid.js')));
		assert.equal(matchAdSdkShim(new URL('https://cdn.example/app.js')), null);
	});
});

describe('src/server/inline', () => {
	test('validates 22-char base64url tokens and enforces single-use directory-scoped takeInline', async () => {
		const token = 'AbCdEf0123456789_-abcd';
		assert.equal(inline.isInlineToken(token), true);
		assert.equal(inline.isInlineToken('short'), false);
		assert.equal(inline.isInlineToken('!'.repeat(22)), false);

		inline.putInline(token, {
			directory: '/stomp/k1/',
			markup: '<h1>hi</h1>',
			url: 'https://app.example/',
		});
		const got = await inline.takeInline(token, '/stomp/k1/');
		assert.ok(got);
		assert.equal(got.markup, '<h1>hi</h1>');

		inline.putInline(token, {
			directory: '/stomp/k1/',
			markup: '<h1>secret</h1>',
			url: 'https://app.example/',
		});
		assert.equal(await inline.takeInline(token, '/stomp/other/'), null);
	});
});

describe('src/server/errorPage', () => {
	test('classifies document destinations and escapes </script> in errorReportScript', () => {
		assert.equal(errorPage.isDocumentDestination('document'), true);
		assert.equal(errorPage.isDocumentDestination('iframe'), true);
		assert.equal(errorPage.isDocumentDestination('frame'), true);
		assert.equal(errorPage.isDocumentDestination('script'), false);

		const script = errorPage.errorReportScript(
			'https://app.example/</script><x>',
			'c1',
		);
		assert.equal(script.includes('</script><x>'), false);
		assert.equal(script.includes('\\u003c/script\\u003e'), true);
	});
});
