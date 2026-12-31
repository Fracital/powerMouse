import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleLazyFonts() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { lazyFonts } from './src/inject/dom/lazyFonts.ts';
				export { blobLoads } from './src/inject/dom/blobLoads';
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
				name: 'stub-lazyfonts-deps',
				setup(build) {
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /blobLoads$/ }, () => ({
						path: 'stub-blobloads',
						namespace: 'stub-blobloads',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-blobloads' }, () => ({
						contents: `export const blobLoads = new Map();`,
						loader: 'js',
					}));
					build.onResolve({ filter: /DOMHooks$/ }, () => ({
						path: 'stub-domhooks',
						namespace: 'stub-domhooks',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-domhooks' }, () => ({
						contents: `
							export const nativeElement = {
								addEventListener(type, fn) {
									this._listeners ??= {};
									(this._listeners[type] ??= []).push(fn);
								},
							};
						`,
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

function makeFixture() {
	class CSSFontFaceRule {
		constructor(cssText) {
			this.cssText = cssText;
		}
	}
	class CSSImportRule {}
	class CSSStyleSheet {
		constructor(rules, ownerNode = { tag: 'style' }) {
			this.cssRules = rules;
			this.ownerNode = ownerNode;
		}
	}

	const marked = [];
	const deleted = [];
	const inserted = [];
	const readyNative = Promise.resolve();
	let loadCalls = 0;

	class FontFaceSet {
		forEach(cb) {
			for (const f of this._faces ?? []) cb(f);
		}
		load() {
			loadCalls++;
			return Promise.resolve(this._faces ?? []);
		}
		get ready() {
			return readyNative;
		}
	}

	const fonts = new FontFaceSet();
	fonts._faces = [];
	const doc = {
		styleSheets: [],
		adoptedStyleSheets: [],
		fonts,
	};

	const client = {
		global: {
			CSSFontFaceRule,
			CSSImportRule,
			CSSStyleSheet,
			FontFaceSet,
			document: doc,
		},
		styleElement: (node) => node,
		getModule: () => ({
			wrapFunction(target, handler) {
				return function (...args) {
					return handler(target, this, args);
				};
			},
		}),
	};

	const marks = new WeakMap();
	const taken = {
		textOf: (r) => r.cssText,
		rules: {
			sheet: {
				delete(idx) {
					deleted.push(idx);
					this.cssRules.splice(idx, 1);
				},
				insert(text, idx) {
					inserted.push({ text, idx });
					this.cssRules.splice(idx, 0, new CSSFontFaceRule(text));
				},
			},
			group: { delete() {}, insert() {} },
		},
		marks,
	};

	return {
		client,
		taken,
		doc,
		fonts,
		marks,
		marked,
		deleted,
		inserted,
		CSSFontFaceRule,
		CSSStyleSheet,
		readyNative,
		getLoadCalls: () => loadCalls,
	};
}

test('lazyFonts registers sentinel in blobLoads and swaps rule on loadingdone', async () => {
	const { lazyFonts, blobLoads } = await bundleLazyFonts();
	const fx = makeFixture();
	const register = lazyFonts(fx.client, fx.taken);

	let copied = 0;
	const sentinel1 = register(
		'https://proxy.test/stomp/font1.woff2',
		'https://app.test/font1.woff2',
		async () => {
			copied++;
			return 'blob:font-copy-1';
		},
	);
	const sentinel2 = register(
		'https://proxy.test/stomp/font2.woff2',
		'https://app.test/font2.woff2',
		async () => 'blob:font-copy-2',
	);
	assert.match(sentinel1, /^data:font\/woff2;s=\d+;base64,/);
	assert.equal(blobLoads.get(sentinel1), 'https://app.test/font1.woff2');

	const owner = { tag: 'style' };
	fx.marks.set(owner, (r) => fx.marked.push(r));
	const rule = new fx.CSSFontFaceRule(
		`@font-face { font-family: "Inter"; font-style: normal; font-weight: 400; src: url(${sentinel1}), url(${sentinel2}); }`,
	);
	fx.doc.styleSheets.push(new fx.CSSStyleSheet([rule], owner));

	const listener = fx.fonts._listeners.loadingdone[0];
	listener({
		fontfaces: [
			{
				family: 'Inter',
				style: 'normal',
				weight: '400',
				stretch: 'normal',
				unicodeRange: 'U+0-10FFFF',
			},
		],
	});

	await new Promise((r) => setTimeout(r, 15));
	assert.equal(copied, 1);
	assert.deepEqual(fx.deleted, [0]);
	assert.equal(fx.inserted.length, 1);
	// First sentinel replaced by blob copy; second restored to its route
	assert.ok(fx.inserted[0].text.includes('blob:font-copy-1'));
	assert.ok(
		fx.inserted[0].text.includes('https://proxy.test/stomp/font2.woff2'),
	);
	assert.equal(fx.marked.length, 1);
});

test('lazyFonts falls back to route on copy error and hooks FontFaceSet.load and ready', async () => {
	const { lazyFonts } = await bundleLazyFonts();
	const fx = makeFixture();
	const register = lazyFonts(fx.client, fx.taken);

	// No pending sentinels -> ready returns native promise directly
	assert.equal(fx.fonts.ready, fx.readyNative);

	const sentinel = register(
		'https://proxy.test/stomp/fail.woff2',
		'https://app.test/fail.woff2',
		async () => {
			throw new Error('network error');
		},
	);
	const rule = new fx.CSSFontFaceRule(
		`@font-face { font-family: "Lato"; src: url(${sentinel}); }`,
	);
	fx.doc.styleSheets.push(new fx.CSSStyleSheet([rule]));

	const face = {
		family: 'Lato',
		style: 'normal',
		weight: '700',
		stretch: 'normal',
		unicodeRange: 'U+0-10FFFF',
		status: 'loaded',
	};
	fx.fonts._faces = [face];

	// Hooked load() calls native load twice (before and after swap settles)
	await fx.fonts.load('700 16px Lato');
	assert.equal(fx.getLoadCalls(), 2);
	assert.equal(fx.inserted.length, 1);
	assert.ok(
		fx.inserted[0].text.includes('https://proxy.test/stomp/fail.woff2'),
	);

	// After all sentinels swapped, ready returns native promise again
	assert.equal(fx.fonts.ready, fx.readyNative);
});
