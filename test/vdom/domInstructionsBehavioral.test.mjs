import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleInstructions() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { instructionData, xmlProlog } from './src/inject/dom/instructions.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-instructions-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/cssURLs$/ }, () => ({
						path: 'stub-css',
						namespace: 'stub-css',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({
						contents: `export function routeCSS(u) { return 'css:' + u.href; }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/rewriteHTML$/ }, () => ({
						path: 'stub-rh',
						namespace: 'stub-rh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rh' }, () => ({
						contents: `export const XML_DOCUMENT_MIMES = ['text/xml'];`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-ru',
						namespace: 'stub-ru',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ru' }, () => ({
						contents: `export function routeURL(kind, u) { return 'https://proxy.test/stomp/' + kind + '/' + encodeURIComponent(u.href); }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
						path: 'stub-surl',
						namespace: 'stub-surl',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surl' }, () => ({
						contents: `export default class StompURL { constructor(u) { this.href = u.href; } }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `export function unrouteURL(_c, href) { return href.startsWith('css:') ? href.slice(4) : null; }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: `
							export function runDocumentOpenListeners() {}
							export function setGlobalParsingState() {}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/cloneNode$/ }, () => ({
						path: 'stub-clone',
						namespace: 'stub-clone',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-clone' }, () => ({
						contents: `
							export const nativeAttributes = () => [];
							export const parseHTML = () => ({ childNodes: [] });
							export default function cloneRawNode() { return null; }
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/sandbox$/ }, () => ({
						path: 'stub-sandbox',
						namespace: 'stub-sandbox',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sandbox' }, () => ({
						contents: `export function stripScripts() {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/stylesheetPIs$/ }, () => ({
						path: 'stub-spi',
						namespace: 'stub-spi',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-spi' }, () => ({
						contents: `export function isStylesheetPI(n) { return n?.target === 'xml-stylesheet'; }`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('instructionData routes css/xsl PIs, restores via pageOf and fold, and respects detached state', async () => {
	const { instructionData } = await bundleInstructions();

	class FakePI {
		constructor(target, data, parent = null) {
			this.target = target;
			this._data = data;
			this._parent = parent;
		}
	}

	const client = {
		baseHref: 'https://app.test/dir/doc.xml',
		baseURL: {},
		global: {
			document: {
				createProcessingInstruction: (t, d) => new FakePI(t, d),
			},
		},
		getModule: () => ({
			wrapFunction(target, handler) {
				return function (...args) {
					return handler(target, this, args);
				};
			},
		}),
	};

	const natives = {
		getData() {
			return this._data;
		},
		setData(v) {
			this._data = v;
		},
		createPI(t, d) {
			return new FakePI(t, d);
		},
		nodeTypeGet() {
			return this._nodeType;
		},
		parentGet() {
			return this._parent;
		},
	};

	const helper = instructionData(client, natives);

	// Detached PI with landing=false stays unrouted
	const detached = new FakePI('xml-stylesheet', '', null);
	helper.settle(detached, 'type="text/css" href="a.css"', false);
	assert.equal(detached._data, 'type="text/css" href="a.css"');

	// Connected PI (parent nodeType === 9) routes CSS href
	const docParent = { _nodeType: 9 };
	const cssPi = new FakePI('xml-stylesheet', '', docParent);
	helper.settle(cssPi, 'type="text/css" href="style.css"', false);
	assert.equal(
		cssPi._data,
		'type="text/css" href="css:https://app.test/dir/style.css"',
	);
	assert.equal(helper.pageOf(cssPi), 'type="text/css" href="style.css"');

	// fold() turns routed PI data back into original page text
	const folded = helper.fold(`<doc><?xml-stylesheet ${cssPi._data}?></doc>`);
	assert.equal(
		folded,
		'<doc><?xml-stylesheet type="text/css" href="style.css"?></doc>',
	);
	assert.equal(helper.fold('<doc/>'), '<doc/>');

	// XSL PI routes via routeURL('binary', ...)
	const xslPi = new FakePI('xml-stylesheet', '', null);
	helper.settle(xslPi, 'type="text/xsl" href="view.xsl"', true);
	assert.ok(
		xslPi._data.includes(
			'https://proxy.test/stomp/binary/' +
				encodeURIComponent('https://app.test/dir/view.xsl'),
		),
	);
});

test('xmlProlog partitions prolog/epilog and falls back cleanly without XSLTProcessor or cross-origin', async () => {
	const { xmlProlog } = await bundleInstructions();

	const piBefore = {
		nodeType: 7,
		target: 'xml-stylesheet',
		data: 'type="text/xsl" href="https://evil.test/s.xsl"',
		_before: true,
	};
	const commentAfter = { nodeType: 8, _before: false };
	const root = {
		compareDocumentPosition: (node) => (node._before ? 2 : 4),
	};
	const parsed = { childNodes: [piBefore, root, commentAfter] };

	// Without XSLTProcessor: land called immediately with prolog/epilog
	let landed = null;
	xmlProlog(
		{
			global: {},
			url: {
				toString: () => 'https://app.test/a.xml',
				url: new URL('https://app.test/a.xml'),
			},
		},
		parsed,
		root,
		(p, e) => (landed = { p, e }),
		() => assert.fail('should not replace'),
	);
	assert.deepEqual(landed, { p: [piBefore], e: [commentAfter] });

	// Cross-origin XSLT PI with XSLTProcessor present: falls back to land
	let fetched = false;
	const crossLanded = await new Promise((resolve) => {
		xmlProlog(
			{
				global: {
					location: { href: 'https://proxy.test/stomp/k1/' },
					XSLTProcessor: class {},
				},
				url: {
					toString: () => 'https://app.test/a.xml',
					url: new URL('https://app.test/a.xml'),
				},
				nativeFetch() {
					fetched = true;
					return Promise.resolve({ ok: true, text: () => Promise.resolve('') });
				},
			},
			parsed,
			root,
			(p, e) => resolve({ p, e }),
			() => assert.fail('should not replace'),
		);
	});
	assert.equal(fetched, false);
	assert.deepEqual(crossLanded, { p: [piBefore], e: [commentAfter] });
});

test('xmlProlog fetches same-origin XSLT, routes import/include hrefs, and calls replace', async () => {
	const { xmlProlog } = await bundleInstructions();

	const piBefore = {
		nodeType: 7,
		target: 'xml-stylesheet',
		data: 'type="text/xsl" href="style.xsl"',
		_before: true,
	};
	const root = {
		compareDocumentPosition: () => 2,
	};
	const parsed = { childNodes: [piBefore, root] };

	const importEl = {
		_href: 'base.xsl',
		getAttribute: () => importEl._href,
		setAttribute: (_k, v) => (importEl._href = v),
	};
	const outputEl = { tag: 'html' };
	const fetchUrls = [];

	class FakeDOMParser {
		parseFromString() {
			return {
				getElementsByTagNameNS(_ns, tag) {
					return tag === 'import' ? [importEl] : [];
				},
			};
		}
	}
	class FakeXSLTProcessor {
		importStylesheet(sheet) {
			this.sheet = sheet;
		}
		transformToDocument() {
			return { documentElement: outputEl };
		}
	}

	const replaced = await new Promise((resolve, reject) => {
		xmlProlog(
			{
				global: {
					location: { href: 'https://proxy.test/stomp/k1/' },
					DOMParser: FakeDOMParser,
					XSLTProcessor: FakeXSLTProcessor,
				},
				url: {
					toString: () => 'https://app.test/dir/a.xml',
					url: new URL('https://app.test/dir/a.xml'),
				},
				nativeFetch(u) {
					fetchUrls.push(u);
					return Promise.resolve({
						ok: true,
						text: () => Promise.resolve('<xsl:stylesheet/>'),
					});
				},
			},
			parsed,
			root,
			() => reject(new Error('should replace, not land')),
			(el) => resolve(el),
		);
	});

	assert.equal(replaced, outputEl);
	assert.equal(
		fetchUrls[0],
		'https://proxy.test/stomp/binary/' +
			encodeURIComponent('https://app.test/dir/style.xsl'),
	);
	assert.equal(
		importEl._href,
		'https://proxy.test/stomp/binary/' +
			encodeURIComponent('https://app.test/dir/base.xsl'),
	);
});
