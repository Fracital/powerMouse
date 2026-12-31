import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleRareAttributes() {
	const entry = `
		export { opaqueDocument, metaRefresh, reportBase } from './src/inject/dom/rareAttributes.ts';
		export { default as StompURL } from './src/StompURL.ts';
		export { LazyWeakSet } from './src/inject/ownCollections.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-client',
				setup(build) {
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: `
							export default class DocumentClient {}
							export const openListeners = [];
							export function addDocumentOpenListener(_g, cb) { openListeners.push(cb); }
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

test('opaqueDocument handles non-HTML, inline route, and blob fallback', async () => {
	const { opaqueDocument, StompURL } = await bundleRareAttributes();
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};

	const plainUrl = new StompURL('data:text/plain,hello', codec, '/stomp/k1/');
	const htmlUrl = new StompURL(
		'data:text/html,<h1>Hi</h1>',
		codec,
		'/stomp/k1/',
	);

	const inlineCalls = [];
	const client = {
		config: {},
		scriptNonce: null,
		inlineDocument(data, href, referrer) {
			inlineCalls.push({ data, href, referrer });
			return '/stomp/k1/inline/doc1';
		},
		global: {
			URL: {
				createObjectURL: () => 'blob:https://proxy.test/abc',
			},
		},
	};

	// Non-HTML data URI returns null.
	assert.equal(opaqueDocument(client, plainUrl, Blob), null);

	// HTML data URI uses inlineDocument with referrer 'data:,'.
	assert.equal(opaqueDocument(client, htmlUrl, Blob), '/stomp/k1/inline/doc1');
	assert.equal(inlineCalls.length, 1);
	assert.equal(inlineCalls[0].referrer, 'data:,');
	assert.equal(inlineCalls[0].data, '<h1>Hi</h1>');

	// Without inline route, falls back to Blob object URL wrapped with proxyBlobURL.
	client.inlineDocument = () => null;
	const fallback = opaqueDocument(client, htmlUrl, Blob);
	assert.ok(fallback && fallback.includes('blob:'));
});

test('metaRefresh preserves original content and writes routed refresh', async () => {
	const { metaRefresh, StompURL } = await bundleRareAttributes();
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const baseURL = new StompURL('https://app.test/', codec, '/stomp/k1/');
	const client = { baseURL, config: {}, nestedRoute: undefined };

	const attrs = new Map([['content', '5; url=https://other.test/next']]);
	const og = new Map();
	const el = {
		getAttribute: (k) => attrs.get(k) ?? null,
		setAttributeOG: (k, v) => og.set(k, v),
		setAttribute: (k, v) => attrs.set(k, v),
	};

	metaRefresh(client, el);
	assert.equal(og.get('content'), '5; url=https://other.test/next');
	assert.ok(attrs.get('content').includes('/stomp/k1/'));
});

test('reportBase reports first base once via timer or DOMContentLoaded', async () => {
	const { reportBase, LazyWeakSet } = await bundleRareAttributes();
	const reported = new LazyWeakSet();
	const refusals = [];
	const docListeners = [];

	const fakeDoc = {
		querySelector: () => baseEl,
		addEventListener: (type, cb) => docListeners.push({ type, cb }),
	};
	const baseEl = { ownerDocument: fakeDoc };
	const otherBase = { ownerDocument: fakeDoc };

	const client = {
		pieces: true,
		global: { document: fakeDoc },
		reportRefusal: (dir, u) => refusals.push({ dir, u: u.href }),
	};
	const url = new URL('https://evil.test/');

	// Non-first base is ignored.
	reportBase(client, otherBase, url, reported);
	assert.equal(reported.has(otherBase), false);

	// First base in own document schedules setTimeout report once.
	reportBase(client, baseEl, url, reported);
	reportBase(client, baseEl, url, reported);
	assert.equal(reported.has(baseEl), true);
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(refusals, [{ dir: 'base-uri', u: 'https://evil.test/' }]);

	// Base in a parsed copy with client.pieces listens for DOMContentLoaded.
	const copyBase = {
		ownerDocument: { querySelector: () => copyBase },
	};
	reportBase(client, copyBase, url, reported);
	assert.equal(docListeners.length, 1);
	assert.equal(docListeners[0].type, 'DOMContentLoaded');
	docListeners[0].cb();
	assert.equal(refusals.length, 2);
});
