import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { sourcePolicy } from './src/inject/dom/sourcePolicy.ts';
				export { siteKeyOf } from './src/inject/dom/site.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'site-stubs',
				setup(build) {
					build.onResolve({ filter: /rewriter$/ }, () => ({
						path: 'rewriter',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						loader: 'js',
						contents: `
							export function getDomain(host) {
								if (host.endsWith('.github.io')) {
									const parts = host.split('.');
									return parts.length >= 3 ? parts.slice(-3).join('.') : host;
								}
								if (/^\\d+(\\.\\d+){3}$/.test(host)) return null;
								const parts = host.split('.');
								return parts.length >= 2 ? parts.slice(-2).join('.') : null;
							}
						`,
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function el(nodeName, attrs = {}, form = null) {
	return {
		nodeName,
		form,
		getAttribute: (name) => attrs[name] ?? null,
	};
}

test('sourcePolicy resolves noreferrer tokens, form submitters, and link referrerpolicy', async () => {
	const { sourcePolicy } = await loadModules();

	assert.equal(sourcePolicy(null), '');
	assert.equal(sourcePolicy(undefined), '');

	// Link with rel=noreferrer (exact and word token, case-insensitive)
	assert.equal(sourcePolicy(el('A', { rel: 'noreferrer' })), 'no-referrer');
	assert.equal(
		sourcePolicy(el('AREA', { rel: 'noopener\tNoReferrer external' })),
		'no-referrer',
	);
	// Partial substring must not match
	assert.equal(sourcePolicy(el('A', { rel: 'xnoreferrer' })), '');
	assert.equal(sourcePolicy(el('A', { rel: 'noreferrerx' })), '');

	// Link referrerpolicy matching valid tokens and ignoring invalid/prototype keys
	assert.equal(
		sourcePolicy(el('A', { referrerpolicy: 'Origin-When-Cross-Origin' })),
		'origin-when-cross-origin',
	);
	assert.equal(sourcePolicy(el('A', { referrerpolicy: 'bogus' })), '');
	assert.equal(sourcePolicy(el('A', { referrerpolicy: 'toString' })), '');

	// Form submitter checks owner form's rel, ignores referrerpolicy on non-links
	const noRefForm = el('FORM', { rel: 'noopener noreferrer' });
	assert.equal(
		sourcePolicy(el('BUTTON', { referrerpolicy: 'unsafe-url' }, noRefForm)),
		'no-referrer',
	);
	assert.equal(
		sourcePolicy(el('BUTTON', { referrerpolicy: 'unsafe-url' })),
		'',
	);

	// Throwing element falls back to ''
	assert.equal(
		sourcePolicy({
			nodeName: 'A',
			getAttribute() {
				throw new Error('boom');
			},
		}),
		'',
	);
});

test('siteKeyOf computes scheme+domain+port, unwraps blob URLs, and returns null for opaque origins', async () => {
	const { siteKeyOf } = await loadModules();

	assert.equal(
		siteKeyOf('https://a.sub.example.com:8443/path'),
		'https://example.com:8443',
	);
	assert.equal(
		siteKeyOf('https://user1.github.io/site'),
		'https://user1.github.io:',
	);
	assert.notEqual(
		siteKeyOf('https://user1.github.io/site'),
		siteKeyOf('https://user2.github.io/site'),
	);
	assert.equal(siteKeyOf('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
	assert.equal(
		siteKeyOf('blob:https://sub.example.com:9000/1234'),
		'https://example.com:9000',
	);
	assert.equal(siteKeyOf('data:text/html,hi'), null);
	assert.equal(siteKeyOf('about:blank'), null);
	assert.equal(siteKeyOf('blob:null/1234'), null);
});
