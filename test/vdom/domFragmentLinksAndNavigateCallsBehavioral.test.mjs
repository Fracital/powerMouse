import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleNavigateCalls() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/navigateCalls.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deferred',
				setup(build) {
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub-deferred',
						namespace: 'stub-deferred',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-deferred' }, () => ({
						contents: `export function deferred() { return (m) => 'MOD:' + m; }`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

async function bundleStompURL() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/StompURL.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('javascriptDocument emits sanitized inline bootstrap and falls back to modifyHTML', async () => {
	const { javascriptDocument } = await bundleNavigateCalls();
	const { default: StompURL } = await bundleStompURL();
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const url = new StompURL('https://app.test/page.html', codec, '/stomp/k1/');

	const calls = [];
	const client = {
		url,
		config: {},
		scriptNonce: 'abc"123<script>',
		inlineDocument(markup, docUrl, referrer) {
			calls.push({ markup, docUrl, referrer });
			return '/stomp/k1/inline/x<y';
		},
	};

	const html1 = javascriptDocument(client, '<b>hi</b>', 'about:blank');
	assert.equal(calls[0].referrer, 'about:blank');
	assert.ok(html1.includes('nonce="abc123script"'));
	assert.ok(html1.includes('\\u003cy'));
	assert.ok(!html1.includes('x<y'));

	const html2 = javascriptDocument(client, '<b>hi</b>', 'other');
	assert.equal(calls[1].referrer, 'https://app.test/page.html');
	assert.ok(html2.includes('location.replace('));

	// When inlineDocument returns null, falls back to deferred modifyHTML.
	client.inlineDocument = () => null;
	assert.equal(javascriptDocument(client, '<p>raw</p>'), 'MOD:<p>raw</p>');
});

test('navigationNavigate routes push/replace against baseHref and applies fragment.live', async () => {
	const { navigationNavigate } = await bundleNavigateCalls();
	const { default: StompURL } = await bundleStompURL();
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const url = new StompURL(
		'https://app.test/dir/page.html',
		codec,
		'/stomp/k1/',
	);

	const navRoutes = [];
	const client = {
		url,
		config: {},
		baseHref: 'https://app.test/base/index.html',
		nestedRoute: undefined,
		global: {
			location: {
				href: 'https://proxy.test/stomp/k1/html/https%3A%2F%2Fapp.test%2Fdir%2Fpage.html',
			},
		},
		navigationRoute(dest) {
			navRoutes.push(dest.href);
			const h = dest.href.indexOf('#');
			const base = h === -1 ? dest.href : dest.href.slice(0, h);
			const frag = h === -1 ? '' : dest.href.slice(h);
			return `/stomp/k1/html/${encodeURIComponent(base)}${frag}`;
		},
	};

	const seen = [];
	const target = (...args) => {
		seen.push(args);
		return 'nav-res';
	};
	const fragment = {
		live: (href) => href.replace('#old', '#live'),
	};

	// Default push resolves relative URL against baseHref and passes options through.
	assert.equal(
		navigationNavigate(client, fragment, target, null, [
			'next.html#old',
			{ state: 1 },
		]),
		'nav-res',
	);
	assert.deepEqual(navRoutes, ['https://app.test/base/next.html#old']);
	assert.ok(seen[0][0].endsWith('#live'));
	assert.deepEqual(seen[0][1], { state: 1 });

	// history: 'replace' routes via routeHTML instead of navigationRoute.
	navigationNavigate(client, fragment, target, null, [
		'replaced.html',
		{ history: 'replace' },
	]);
	assert.equal(navRoutes.length, 1);
	assert.ok(seen[1][0].startsWith('https://proxy.test/stomp/k1/html/'));

	// Invalid URL delegates raw args to browser target.
	navigationNavigate(client, fragment, target, null, ['http://[']);
	assert.deepEqual(seen[2], ['http://[']);
});
