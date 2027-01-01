import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs, plugins = []) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/fragmentLinks.ts rewrites same-document fragment hrefs and restores/seals after click', async () => {
	const stubPlugin = {
		name: 'fragment-links-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
				path: 'stomp-url-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^stomp-url-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export default class StompURL { constructor(url) { this.url = url; } static from(url) { return new StompURL(url); } }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/\.\.\/rewriteHTML$/ }, () => ({
				path: 'rewrite-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^rewrite-stub$/, namespace: 'stub' }, () => ({
				contents: `export function routeHTML(url) { return '/stomp/id/html/' + url.url.href; }`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
				path: 'unroute-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^unroute-stub$/, namespace: 'stub' }, () => ({
				contents: `export function unrouteURL(_client, href) {
					return href.includes('/html/') ? href.split('/html/')[1] : null;
				}`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/modules\/MutationObserver$/ }, () => ({
				path: 'mo-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^mo-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const hookWrite = (_el, _names, fn) => fn();',
				loader: 'js',
			}));
		},
	};
	const { fragmentLink } = await bundleAndImport(
		path.join(ROOT, 'src/inject/dom/fragmentLinks.ts'),
		[stubPlugin],
	);

	const client = {
		url: { url: new URL('https://a.example/page') },
		config: {},
		nestedRoute: false,
	};
	const sets = [];
	const posted = [];
	let sealed = 0;
	let active = 0;
	const state = {
		href: () => 'https://proxy.example/stomp/id/html/https://a.example/page',
		post: (cb) => posted.push(cb),
		setAttribute: (_name, val) => sets.push(val),
		inFlight: () => active,
		seal: () => {
			sealed++;
		},
	};
	const fragment = {
		live: (addr) => (addr.includes('#live') ? `${addr}-unsealed` : addr),
	};

	// Unrouted URL is ignored
	fragmentLink(client, fragment, {}, 'https://other.example/x#live', state);
	assert.equal(sets.length, 0);

	// Different document is ignored
	fragmentLink(
		client,
		fragment,
		{},
		'/stomp/id/html/https://a.example/other#live',
		state,
	);
	assert.equal(sets.length, 0);

	// Same document with unchanged live() is ignored
	fragmentLink(
		client,
		fragment,
		{},
		'/stomp/id/html/https://a.example/page#plain',
		state,
	);
	assert.equal(sets.length, 0);

	// Same document with live() change swaps href, restores, and seals when not in flight
	const routed = '/stomp/id/html/https://a.example/page#live';
	fragmentLink(client, fragment, {}, routed, state);
	assert.deepEqual(sets, [
		'https://proxy.example/stomp/id/html/https://a.example/page#live-unsealed',
	]);
	posted.pop()();
	assert.equal(sets.at(-1), routed);
	assert.equal(sealed, 1);

	// When inFlight() > 0, post restores href without calling seal()
	active = 1;
	fragmentLink(client, fragment, {}, routed, state);
	posted.pop()();
	assert.equal(sealed, 1);
});

test('src/inject/dom/navigateCalls.ts javascriptDocument and navigationNavigate edges', async () => {
	const stubPlugin = {
		name: 'navigate-calls-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
				path: 'stomp-url-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^stomp-url-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export default class StompURL { constructor(url) { this.url = url; } static from(url) { return new StompURL(url); } }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/\.\.\/rewriteHTML$/ }, () => ({
				path: 'rewrite-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^rewrite-stub$/, namespace: 'stub' }, () => ({
				contents: `export function routeHTML(url) { return '/replaced/' + url.url.href; }`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
				path: 'deferred-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^deferred-stub$/, namespace: 'stub' }, () => ({
				contents: `export const deferred = () => (markup) => 'fallback:' + markup;`,
				loader: 'js',
			}));
		},
	};
	const { javascriptDocument, navigationNavigate } = await bundleAndImport(
		path.join(ROOT, 'src/inject/dom/navigateCalls.ts'),
		[stubPlugin],
	);

	const inlineCalls = [];
	const client = {
		url: {
			url: new URL('https://a.example/dir/'),
			toString: () => 'https://a.example/dir/',
		},
		baseHref: 'https://a.example/dir/',
		config: {},
		nestedRoute: false,
		scriptNonce: 'abc"123<bad',
		global: {
			location: { href: 'https://proxy.example/stomp/id/html/page' },
		},
		inlineDocument: (markup, url, docUrl) => {
			inlineCalls.push([markup, url, docUrl]);
			return markup === 'fallback' ? null : '/inline/<script>';
		},
		navigationRoute: (dest) => `/nav/${dest.href}`,
	};

	const bootstrap = javascriptDocument(client, '<b>hi</b>', 'about:blank');
	assert.equal(
		bootstrap,
		'<!doctype html><script nonce="abc123bad">location.replace("/inline/\\u003cscript>")</script>',
	);
	assert.deepEqual(inlineCalls, [
		['<b>hi</b>', 'https://a.example/dir/', 'about:blank'],
	]);

	// Fallback when inlineDocument returns null
	assert.equal(javascriptDocument(client, 'fallback'), 'fallback:fallback');

	// navigationNavigate passes invalid URL straight to native target
	const calls = [];
	const target = (...args) => calls.push(args);
	navigationNavigate(client, undefined, target, null, [
		'http://[::1',
		{ state: 1 },
	]);
	assert.deepEqual(calls, [['http://[::1', { state: 1 }]]);

	// Normal navigation uses navigationRoute and fragment.live
	calls.length = 0;
	const fragment = { live: (href) => `${href}#ok` };
	navigationNavigate(client, fragment, target, null, [
		'next.html',
		{ state: 2 },
	]);
	assert.deepEqual(calls, [
		[
			'https://proxy.example/nav/https://a.example/dir/next.html#ok',
			{ state: 2 },
		],
	]);

	// history: 'replace' uses routeHTML
	calls.length = 0;
	navigationNavigate(client, undefined, target, null, [
		'rep.html',
		{ history: 'replace' },
	]);
	assert.deepEqual(calls, [
		['/replaced/https://a.example/dir/rep.html', { history: 'replace' }],
	]);
});
