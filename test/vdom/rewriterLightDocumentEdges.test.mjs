import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}rewriter-light-doc-edges-bundle.mjs`;

const mockPlugin = {
	name: 'mock-rld-deps',
	setup(build) {
		const map = new Map([
			['./wasm/rewriter', 'rw'],
			['./wasm/scanner', 'sc'],
			['./wasm/suffix', 'sf'],
			['./wasm/thread', 'th'],
			['./rewriterContext', 'ctx'],
			['./rewriteJS', 'rjs'],
			['./scriptLead', 'lead'],
			['./libGlobals', 'glob'],
			['./functionSource', 'fs'],
			['./cssURL', 'cssurl'],
			['./mock-rld-state', 'state'],
		]);
		build.onResolve({ filter: /^\.\/mock-rld-state$/ }, () => ({
			path: 'state',
			namespace: 'mock-rld',
		}));
		build.onResolve({ filter: /^\.\// }, (args) => {
			if (
				args.importer.endsWith('src/rewriterLightDocument.ts') ||
				args.importer.endsWith('src/rewriterLightWorker.ts') ||
				args.importer.endsWith('src/rewriterLight.ts') ||
				args.importer === '<stdin>'
			) {
				const kind = map.get(args.path);
				if (kind) return { path: kind, namespace: 'mock-rld' };
			}
			return null;
		});
		build.onLoad({ filter: /.*/, namespace: 'mock-rld' }, (args) => {
			if (args.path === 'state') {
				return {
					loader: 'js',
					contents: `
						export const __st = {
							hasRw: false,
							styleCalls: 0,
							styleOut: null,
							linkOut: null,
							pin: null,
							domainOut: undefined,
							suffixOut: undefined,
						};
					`,
				};
			}
			if (args.path === 'cssurl') {
				return {
					loader: 'js',
					contents: `
						export const LAZY_CONTEXTS = ['stylesheet', 'styleAttr'];
						export const MAY_ROUTE = /url\\(|@import/i;
					`,
				};
			}
			if (args.path === 'sc') {
				return {
					loader: 'js',
					contents: `
						import { __st } from './mock-rld-state';
						export function rewriteStyles() {
							__st.styleCalls++;
							return __st.styleOut;
						}
					`,
				};
			}
			if (args.path === 'sf') {
				return {
					loader: 'js',
					contents: `
						import { __st } from './mock-rld-state';
						export function domainOf() { return __st.domainOut; }
						export function publicSuffixOf() { return __st.suffixOut; }
						export function suffixListPin() { return __st.pin; }
					`,
				};
			}
			if (args.path === 'rw') {
				return {
					loader: 'js',
					contents: `
						import { __st } from './mock-rld-state';
						export const counts = { answered: 0, declined: 0, early: 0 };
						export function hasRewriter() { return __st.hasRw; }
						export function parsesInWasm() { return null; }
						export function printInWasm() { return null; }
						export function rewriteInWasm() { return null; }
						export function takeApart() { return ''; }
						export function linkInWasm() { return __st.linkOut; }
					`,
				};
			}
			if (args.path === 'th') {
				return {
					loader: 'js',
					contents: `
						export function adoptModule() {}
						export function hasModule() { return false; }
						export function evictIdleInstances() { return 0; }
					`,
				};
			}
			if (args.path === 'ctx') {
				return {
					loader: 'js',
					contents: `
						export function enter(json) {
							const parsed = JSON.parse(json);
							return { url: new URL(parsed.url), config: {} };
						}
					`,
				};
			}
			if (args.path === 'rjs') {
				return {
					loader: 'js',
					contents: `export function cannotRewrite() { return '/*CANNOT*/'; }`,
				};
			}
			if (args.path === 'lead') {
				return {
					loader: 'js',
					contents: `export function scriptLead() { return ''; }`,
				};
			}
			if (args.path === 'glob') {
				return { loader: 'js', contents: `export const messages = [];` };
			}
			return {
				loader: 'js',
				contents: `export function reportKeptSources() {}`,
			};
		});
	},
};

await esbuild.build({
	stdin: {
		contents: `
			export { api as docApi } from './src/rewriterLightDocument.ts';
			export { api as workerApi } from './src/rewriterLightWorker.ts';
			export { __st } from './mock-rld-state';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	plugins: [mockPlugin],
	outfile: bundlePath,
	logLevel: 'silent',
});

const { docApi, workerApi, __st } = await import(
	pathToFileURL(bundlePath).href
);

const ctxJson = JSON.stringify({ url: 'https://example.test/a.css' });

describe('rewriterLightDocument.ts and rewriterLightWorker.ts', () => {
	test('docApi handles CSS fast-skip, missing module, style counter, link(), and suffixList()', () => {
		// Fast-skip CSS without url() or @import.
		assert.equal(
			docApi.css(ctxJson, 'a { color: red; }', 'stylesheet'),
			'a { color: red; }',
		);
		assert.equal(__st.styleCalls, 0);

		// Missing module with routable CSS sets needs().
		__st.hasRw = false;
		__st.styleOut = null;
		assert.equal(
			docApi.css(ctxJson, 'a { background: url(x.png); }', 'stylesheet'),
			null,
		);
		assert.equal(docApi.needs(), true);
		assert.equal(__st.styleCalls, 1);

		// Successful rewrite increments styleRewrites() counter.
		__st.hasRw = true;
		__st.styleOut = 'a { background: url(/proxied/x.png); }';
		assert.equal(
			docApi.css(ctxJson, 'a { background: url(x.png); }', 'stylesheet'),
			'a { background: url(/proxied/x.png); }',
		);
		assert.equal(docApi.styleRewrites(), '1 0');

		// Non-lazy context leaves CSS untouched without calling scanner.
		const before = __st.styleCalls;
		assert.equal(
			docApi.css(ctxJson, 'a { background: url(x.png); }', 'unknown'),
			'a { background: url(x.png); }',
		);
		assert.equal(__st.styleCalls, before);

		// link() calls stopped() when linkInWasm returns null.
		__st.hasRw = false;
		__st.linkOut = null;
		assert.equal(docApi.link('a\0b'), null);
		assert.equal(docApi.needs(), true);

		__st.hasRw = true;
		__st.linkOut = { linked: 'merged\0facade' };
		assert.equal(docApi.link('a\0b'), 'merged\0facade');

		// suffixList() formats commit + date or empty string.
		__st.pin = null;
		assert.equal(docApi.suffixList(), '');
		__st.pin = { commit: 'abc123', date: '2026-12-01' };
		assert.equal(docApi.suffixList(), 'abc123 2026-12-01');
	});

	test('workerApi omits CSS and suffix backends cleanly', () => {
		__st.hasRw = true;
		assert.equal(
			workerApi.css(ctxJson, 'a { color: blue; }', 'stylesheet'),
			'a { color: blue; }',
		);
		assert.equal(workerApi.domain('example.test'), null);
		assert.equal(workerApi.publicSuffix('example.test'), null);
		assert.equal(workerApi.suffixList(), '');
	});
});
