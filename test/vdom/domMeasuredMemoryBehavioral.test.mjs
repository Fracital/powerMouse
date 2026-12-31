import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleMeasuredMemory() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/measuredMemory.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `
							export function scopePrefix(c) { return c._scope; }
							export function unrouteURL(c, href) {
								const prefix = c._scope + 'html/';
								if (!href.startsWith(prefix)) return null;
								return decodeURIComponent(href.slice(prefix.length));
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/longEntryNatives$/ }, () => ({
						path: 'stub-len',
						namespace: 'stub-len',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-len' }, () => ({
						contents: `
							export function nativeQuery(selector) {
								return this.querySelectorAll(selector);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
						path: 'stub-domhooks',
						namespace: 'stub-domhooks',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-domhooks' }, () => ({
						contents: `
							export const nativeElement = {
								getAttribute(name) {
									return this._attrs[name] ?? null;
								},
							};
						`,
						loader: 'js',
					}));
					build.onResolve(
						{ filter: /^\.\/modules\/MutationObserver$/ },
						() => ({
							path: 'stub-mo',
							namespace: 'stub-mo',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents: `
							export function markerPrefix() { return 'data-stomp-'; }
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

const CLIENT_KEY = '__stompClient';

function makeElement(localName, attrs) {
	return { localName, _attrs: attrs };
}

function makeDoc(elements) {
	return {
		querySelectorAll(sel) {
			assert.equal(sel, 'iframe,frame,object,embed');
			return elements;
		},
	};
}

function makeClient({ scope, doc, parentClient = null, parentThrows = false }) {
	const win = {};
	const client = {
		_scope: scope,
		names: { client: CLIENT_KEY },
		global: { document: doc },
	};
	Object.defineProperty(client, 'parent', {
		get() {
			if (parentThrows) throw new Error('SecurityError');
			if (parentClient) return parentClient.win;
			return win;
		},
	});
	win[CLIENT_KEY] = client;
	return { client, win };
}

test('measuredMemory filters proxy-origin entries, subtracts bytes, and unroutes page URLs', async () => {
	const { measuredMemory } = await bundleMeasuredMemory();
	const scope = 'https://proxy.test/stomp/';
	const { client } = makeClient({ scope, doc: makeDoc([]) });
	const filter = measuredMemory(client);

	const measured = {
		bytes: 1000,
		breakdown: [
			{
				bytes: 300,
				attribution: [
					{
						url: 'https://proxy.test/stomp/html/https%3A%2F%2Fapp.test%2Fpage',
					},
				],
			},
			{
				bytes: 250,
				attribution: [{ url: 'https://proxy.test/controller.html' }],
			},
			{
				bytes: 200,
				attribution: [
					{ url: 'https://proxy.test/transport-worker.js' },
					{
						url: 'https://proxy.test/stomp/html/https%3A%2F%2Fcdn.test%2Flib.js',
					},
				],
			},
			{
				bytes: 150,
				attribution: [{ url: 'https://external.test/script.js' }],
			},
			{
				bytes: 100,
				attribution: [],
			},
		],
	};

	const out = filter(measured);
	assert.equal(out, measured);
	assert.equal(out.bytes, 750);
	assert.equal(out.breakdown.length, 4);
	assert.equal(out.breakdown[0].attribution[0].url, 'https://app.test/page');
	assert.deepEqual(out.breakdown[1].attribution, [
		{ url: 'https://cdn.test/lib.js' },
	]);
	assert.equal(
		out.breakdown[2].attribution[0].url,
		'https://external.test/script.js',
	);
	assert.deepEqual(out.breakdown[3].attribution, []);
});

test('measuredMemory handles cross-origin-aggregated scope with and without container', async () => {
	const { measuredMemory } = await bundleMeasuredMemory();
	const scope = 'https://proxy.test/stomp/';
	const { client } = makeClient({ scope, doc: makeDoc([]) });
	const filter = measuredMemory(client);

	const measured = {
		bytes: 500,
		breakdown: [
			{
				bytes: 200,
				attribution: [{ scope: 'cross-origin-aggregated' }],
			},
			{
				bytes: 300,
				attribution: [
					{
						scope: 'cross-origin-aggregated',
						container: {
							id: 'f1',
							src: 'https://proxy.test/stomp/html/https%3A%2F%2Fembed.test%2F',
						},
					},
				],
			},
		],
	};

	const out = filter(measured);
	assert.equal(out.bytes, 300);
	assert.equal(out.breakdown.length, 1);
	assert.equal(
		out.breakdown[0].attribution[0].container.src,
		'https://embed.test/',
	);
});

test('measuredMemory rewrites container src from iframe and object markers across parent chain', async () => {
	const { measuredMemory } = await bundleMeasuredMemory();
	const scope = 'https://proxy.test/stomp/';
	const routedIframe =
		'https://proxy.test/stomp/html/https%3A%2F%2Fframe.test%2Fpage';
	const routedObject =
		'https://proxy.test/stomp/html/https%3A%2F%2Fobj.test%2Fdoc';
	const routedFallback = 'https://proxy.test/stomp/other/raw-path';

	const parentDoc = makeDoc([
		makeElement('iframe', {
			id: 'parent-frame',
			src: routedIframe,
			'data-stomp-src': '/relative/frame.html',
		}),
	]);
	const parent = makeClient({ scope, doc: parentDoc, parentThrows: true });

	const childDoc = makeDoc([
		makeElement('object', {
			data: routedObject,
			'data-stomp-data': '//obj.test/original.svg',
		}),
	]);
	const child = makeClient({ scope, doc: childDoc, parentClient: parent });
	const filter = measuredMemory(child.client);

	const measured = {
		bytes: 600,
		breakdown: [
			{
				bytes: 200,
				attribution: [
					{
						url: 'https://external.test/a',
						container: { id: 'parent-frame', src: routedIframe },
					},
				],
			},
			{
				bytes: 200,
				attribution: [
					{
						url: 'https://external.test/b',
						container: { id: '', src: routedObject },
					},
				],
			},
			{
				bytes: 200,
				attribution: [
					{
						url: 'https://external.test/c',
						container: { id: 'missing', src: routedFallback },
					},
				],
			},
		],
	};

	const out = filter(measured);
	assert.equal(
		out.breakdown[0].attribution[0].container.src,
		'/relative/frame.html',
	);
	assert.equal(
		out.breakdown[1].attribution[0].container.src,
		'//obj.test/original.svg',
	);
	assert.equal(out.breakdown[2].attribution[0].container.src, routedFallback);
});

test('measuredMemory returns unexpected input shapes without throwing', async () => {
	const { measuredMemory } = await bundleMeasuredMemory();
	const { client } = makeClient({
		scope: 'https://proxy.test/stomp/',
		doc: makeDoc([]),
	});
	const filter = measuredMemory(client);

	assert.equal(filter(null), null);
	const weird = { nope: true };
	assert.equal(filter(weird), weird);
});
