import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleFragmentLinks() {
	const entry = `
		export { fragmentLink } from './src/inject/dom/fragmentLinks.ts';
		export { default as StompURL } from './src/StompURL.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve(
						{ filter: /^\.\/modules\/MutationObserver$/ },
						() => ({
							path: 'stub-mo',
							namespace: 'stub-mo',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents:
							'export function hookWrite(_el, _attrs, fn) { return fn(); }',
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `
							export function unrouteURL(_client, href) {
								const m = /\\/html\\/([^#]+)(#.*)?$/.exec(href);
								if (!m) return null;
								const frag = m[2] ? m[2].replace('#~', '#') : '';
								return decodeURIComponent(m[1]) + frag;
							}
						`,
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

function makeClient(StompURL) {
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const url = new StompURL('https://app.test/page.html', codec, '/stomp/k1/');
	return {
		url,
		baseHref: 'https://app.test/page.html',
		codec,
		directory: '/stomp/k1/',
		scope: '/stomp/',
		isDOM: true,
		config: {},
		nestedRoute: undefined,
		global: { location: { origin: 'https://proxy.test' } },
	};
}

test('fragmentLink swaps href to live fragment for click and restores/seals after', async () => {
	const { fragmentLink, StompURL } = await bundleFragmentLinks();
	const client = makeClient(StompURL);
	const docHref =
		'https://proxy.test/stomp/k1/html/https%3A%2F%2Fapp.test%2Fpage.html';
	const routedSameDoc =
		'https://proxy.test/stomp/k1/html/https%3A%2F%2Fapp.test%2Fpage.html#~sec';
	const routedOtherDoc =
		'https://proxy.test/stomp/k1/html/https%3A%2F%2Fapp.test%2Fother.html#~sec';

	const writes = [];
	const posted = [];
	let sealed = 0;
	let inFlight = 0;

	const ops = {
		href: () => docHref,
		post: (cb) => posted.push(cb),
		setAttribute(name, val) {
			writes.push([name, val]);
		},
		inFlight: () => inFlight,
		seal: () => {
			sealed += 1;
		},
	};
	const fragment = {
		live: (address) => address.replace('#~sec', '#sec'),
	};

	// Different document link is ignored.
	fragmentLink(client, fragment, {}, routedOtherDoc, ops);
	assert.equal(writes.length, 0);

	// Same-document link with live === address is ignored.
	fragmentLink(client, { live: (a) => a }, {}, routedSameDoc, ops);
	assert.equal(writes.length, 0);

	// Same-document link swaps href to live fragment and restores + seals when !inFlight.
	fragmentLink(client, fragment, {}, routedSameDoc, ops);
	assert.equal(writes.length, 1);
	assert.equal(writes[0][0], 'href');
	assert.ok(writes[0][1].endsWith('#sec'));

	posted.shift()();
	assert.equal(writes.length, 2);
	assert.equal(writes[1][1], routedSameDoc);
	assert.equal(sealed, 1);

	// When a navigation is in flight, restores href without sealing.
	inFlight = 1;
	fragmentLink(client, fragment, {}, routedSameDoc, ops);
	posted.shift()();
	assert.equal(sealed, 1);
});
