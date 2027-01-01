import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadSameOrigin() {
	const res = await esbuild.build({
		entryPoints: ['src/inject/dom/modules/Context.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\./ }, (args) => {
						if (args.path.endsWith('modules/Context.ts')) return null;
						return { path: args.path, namespace: 'stub-dep' };
					});
					build.onLoad({ filter: /.*/, namespace: 'stub-dep' }, () => ({
						contents: `
							export default class Stub {}
							export const urlLike = () => false;
							export const applyDescriptors = () => {};
							export const catchRequiredArguments = () => {};
							export const usePrototype = () => {};
							export const routedPrefix = () => '';
							export const unrouteURL = (u) => u;
							export const failsToParse = () => false;
							export const withStack = (e) => e;
							export const nativeFunction = (f) => f;
							export const LazySet = Set;
							export const LazyWeakMap = WeakMap;
							export const OwnWeakMap = WeakMap;
							export const OwnWeakSet = WeakSet;
							export const addDocumentOpenListener = () => {};
							export const deferred = () => () => {};
							export const frameDestination = () => null;
							export const frameOfHeld = () => null;
							export const heldBefore = () => null;
							export const safeDeref = () => null;
							export const foreignWindow = () => false;
							export const nativeOrigin = () => '';
							export const siteWindows = () => [];
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports.sameOrigin;
}

test('sameOrigin fast path preserves URL, blob, port, IPv4, and error parity', async () => {
	const sameOrigin = await loadSameOrigin();

	// Canonical lowercase http/https fast-path cases.
	assert.equal(
		sameOrigin('https://example.com/a', 'https://example.com/a'),
		true,
	);
	assert.equal(
		sameOrigin('https://example.com/a?x=1', 'https://example.com/b#y'),
		true,
	);
	assert.equal(
		sameOrigin('https://example.com/a', 'https://sub.example.com/a'),
		false,
	);
	assert.equal(
		sameOrigin('https://example.com/a', 'http://example.com/a'),
		false,
	);
	assert.equal(sameOrigin('http://a.example', 'http://a.example/path'), true);

	// Fallback cases handled by URL parser.
	assert.equal(
		sameOrigin('https://example.com:443/a', 'https://example.com/b'),
		true,
	);
	assert.equal(
		sameOrigin('http://example.com:80/a', 'http://example.com/b'),
		true,
	);
	assert.equal(
		sameOrigin('https://example.com:8443/a', 'https://example.com/b'),
		false,
	);
	assert.equal(
		sameOrigin('https://EXAMPLE.COM/a', 'https://example.com/b'),
		true,
	);
	assert.equal(
		sameOrigin('blob:https://example.com/uuid-1', 'https://example.com/page'),
		false,
	);
	assert.equal(
		sameOrigin(
			'blob:https://example.com/uuid-1',
			'blob:https://example.com/uuid-2',
		),
		true,
	);
	assert.equal(
		sameOrigin('blob:https://example.com/uuid-1', 'https://other.example/page'),
		false,
	);
	assert.equal(sameOrigin('http://127.0.0.1/a', 'http://127.0.0.1/b'), true);
	assert.equal(
		sameOrigin('https://example.com./a', 'https://example.com./b'),
		true,
	);
	assert.equal(
		sameOrigin('https://example.com./a', 'https://example.com/b'),
		false,
	);

	// Invalid URLs still throw TypeError even when identical.
	assert.throws(() => sameOrigin('not-a-url', 'not-a-url'), TypeError);
	assert.equal(sameOrigin('https://a..b/x', 'https://a..b/y'), true);
});
