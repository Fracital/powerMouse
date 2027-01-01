import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigateCalls() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { javascriptDocument, navigationNavigate } from './src/inject/dom/navigateCalls.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-deferred',
				setup(build) {
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub:deferred',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function deferred(name) {
								return (...args) => 'MODIFIED_HTML:' + name + ':' + args[0];
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeClient() {
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
		encodeStable: (s) => encodeURIComponent(s),
	};
	return {
		codec,
		directory: '/stomp/abc123/',
		config: {
			directory: '/stomp/abc123/',
			scope: '/stomp/',
			codec,
		},
		url: {
			codec,
			directory: '/stomp/abc123/',
			url: new URL('https://example.test/app/page.html'),
			origin: 'https://example.test',
			toString: () => 'https://example.test/app/page.html',
		},
		baseHref: 'https://example.test/base/',
		nestedRoute: false,
		scriptNonce: 'abc"<>123+/=',
		global: {
			location: new URL('https://proxy.test/stomp/abc123/html/example.test'),
		},
		inlineDocument(markup, url, referrer) {
			if (markup === 'USE_FALLBACK') return '';
			return `/stomp/abc123/inline/</script>?r=${encodeURIComponent(referrer)}&u=${encodeURIComponent(url)}`;
		},
		navigationRoute(dest) {
			return `https://proxy.test/stomp/abc123/html/${encodeURIComponent(dest.href)}`;
		},
	};
}

test('javascriptDocument escapes route breakout characters, strips invalid nonce chars, and handles about:blank and fallback', async () => {
	const { javascriptDocument } = await loadNavigateCalls();
	const client = makeClient();

	const htmlBlank = javascriptDocument(client, '<h1>hi</h1>', 'about:blank');
	assert.equal(htmlBlank.includes('nonce="abc123+/="'), true);
	assert.equal(htmlBlank.includes('</script>?'), false);
	assert.equal(htmlBlank.includes('\\u003c/script>'), true);
	assert.equal(htmlBlank.includes('r=about%3Ablank'), true);
	assert.equal(htmlBlank.startsWith('<!doctype html><script '), true);

	const htmlSrcdoc = javascriptDocument(client, '<h1>hi</h1>', 'about:srcdoc');
	assert.equal(
		htmlSrcdoc.includes(
			encodeURIComponent('https://example.test/app/page.html'),
		),
		true,
	);

	// Empty inlineDocument return falls back to deferred('modifyHTML').
	assert.equal(
		javascriptDocument(client, 'USE_FALLBACK'),
		'MODIFIED_HTML:modifyHTML:USE_FALLBACK',
	);
});

test('navigationNavigate resolves against baseHref, handles replace/assign, invalid URLs, and fragment.live()', async () => {
	const { navigationNavigate } = await loadNavigateCalls();
	const client = makeClient();
	const calls = [];
	const target = function (...args) {
		calls.push(args);
		return 'nav-result';
	};

	// Relative URL resolves against baseHref and passes through fragment.live.
	const fragment = { live: (u) => `LIVE:${u}` };
	const r1 = navigationNavigate(client, fragment, target, null, [
		'next.html',
		{ state: 1 },
	]);
	assert.equal(r1, 'nav-result');
	assert.equal(
		calls[0][0],
		`LIVE:https://proxy.test/stomp/abc123/html/${encodeURIComponent('https://example.test/base/next.html')}`,
	);
	assert.deepEqual(calls[0][1], { state: 1 });

	// history: 'replace' routes via routeHTML instead of navigationRoute.
	navigationNavigate(client, undefined, target, null, [
		'replaced.html',
		{ history: 'replace' },
	]);
	assert.match(calls[1][0], /^\/stomp\/abc123\/html\//);
	assert.equal(
		calls[1][0].includes(
			encodeURIComponent('https://example.test/base/replaced.html'),
		),
		true,
	);

	// Invalid URL passes original args straight to native target.
	client.baseHref = 'not a url';
	navigationNavigate(client, fragment, target, null, ['http://[::1']);
	assert.deepEqual(calls[2], ['http://[::1']);
});
