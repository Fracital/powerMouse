import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLazyFonts() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { lazyFonts } from './src/inject/dom/lazyFonts.ts';
				export { blobLoads } from './src/inject/dom/blobLoads.ts';
			`,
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
				name: 'stub-dom-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
						path: 'stub:Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
						path: 'stub:DOMHooks',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^stub:Proxy$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^stub:DOMHooks$/, namespace: 'stub' },
						() => ({
							contents: `
								export const nativeElement = {
									addEventListener(type, fn) {
										this.__listeners.set(type, fn);
									},
								};
							`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('lazyFonts issues empty-glyph sentinels, records blobLoads, and swaps matching @font-face rules on load()', async () => {
	const { lazyFonts, blobLoads } = await loadLazyFonts();

	class FakeStyleSheet {
		constructor(cssRules) {
			this.cssRules = cssRules;
		}
		deleteRule(idx) {
			this.cssRules.splice(idx, 1);
		}
		insertRule(text, idx) {
			this.cssRules.splice(idx, 0, new FakeFontFaceRule(text));
			return idx;
		}
	}
	class FakeFontFaceRule {
		constructor(cssText) {
			this.cssText = cssText;
		}
	}
	class FakeImportRule {}

	const loadedFace = {
		family: '"Inter Var"',
		style: 'normal',
		weight: '400',
		stretch: 'normal',
		unicodeRange: 'U+0-FF',
		status: 'loaded',
	};
	const listeners = new Map();
	class FakeFontFaceSet {
		constructor() {
			this.__listeners = listeners;
		}
		forEach(fn) {
			fn(loadedFace);
		}
		async load() {
			return [loadedFace];
		}
		get ready() {
			return Promise.resolve(this);
		}
	}

	const ownerNode = {};
	const sheet = new FakeStyleSheet([]);
	sheet.ownerNode = ownerNode;
	const fonts = new FakeFontFaceSet();
	const client = {
		styleElement: (node) => (node === ownerNode ? ownerNode : null),
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			CSSFontFaceRule: FakeFontFaceRule,
			CSSImportRule: FakeImportRule,
			CSSStyleSheet: FakeStyleSheet,
			FontFaceSet: FakeFontFaceSet,
			document: {
				fonts,
				styleSheets: [sheet],
				adoptedStyleSheets: [],
			},
		},
	};
	const marked = [];
	const marks = new WeakMap();
	marks.set(ownerNode, (rule) => marked.push(rule));

	const makeSentinel = lazyFonts(client, {
		textOf: (r) => r.cssText,
		rules: {
			sheet: {
				delete: FakeStyleSheet.prototype.deleteRule,
				insert: FakeStyleSheet.prototype.insertRule,
			},
			group: {
				delete: FakeStyleSheet.prototype.deleteRule,
				insert: FakeStyleSheet.prototype.insertRule,
			},
		},
		marks,
	});

	let copyCalls = 0;
	const s1 = makeSentinel(
		'https://proxy.test/stomp/binary/font1.woff2',
		'https://fonts.example/inter1.woff2',
		async () => {
			copyCalls++;
			return 'blob:https://proxy.test/inter1';
		},
	);
	const s2 = makeSentinel(
		'https://proxy.test/stomp/binary/font2.woff2',
		'https://fonts.example/inter2.woff2',
		async () => {
			copyCalls++;
			return 'blob:https://proxy.test/inter2';
		},
	);
	assert.match(s1, /^data:font\/woff2;s=\d+;base64,/);
	assert.equal(blobLoads.get(s1), 'https://fonts.example/inter1.woff2');
	assert.equal(blobLoads.get(s2), 'https://fonts.example/inter2.woff2');

	sheet.cssRules.push(
		new FakeFontFaceRule(
			`@font-face { font-family: "Inter Var"; font-style: normal; font-weight: 400; font-stretch: normal; unicode-range: U+0-FF; src: url(${s1}), url(${s2}); }`,
		),
	);

	await fonts.load('400 16px "Inter Var"');
	assert.equal(copyCalls, 1, 'only the first source sentinel should be copied');
	assert.match(sheet.cssRules[0].cssText, /blob:https:\/\/proxy\.test\/inter1/);
	assert.match(
		sheet.cssRules[0].cssText,
		/https:\/\/proxy\.test\/stomp\/binary\/font2\.woff2/,
	);
	assert.equal(marked.length, 1);
	assert.equal(listeners.has('loadingdone'), true);
});
