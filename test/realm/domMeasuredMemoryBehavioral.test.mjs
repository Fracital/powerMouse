import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function loadMeasuredMemory() {
	const res = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/inject/dom/measuredMemory.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-measured-memory-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'Unroute',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/longEntryNatives$/ }, () => ({
						path: 'longEntryNatives',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
						path: 'DOMHooks',
						namespace: 'stub',
					}));
					build.onResolve(
						{ filter: /^\.\/modules\/MutationObserver$/ },
						() => ({
							path: 'MutationObserver',
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'Unroute') {
							return {
								contents: `
									export const scopePrefix = () => 'https://proxy.test/stomp/';
									export const unrouteURL = (_c, u) => u.startsWith('https://proxy.test/stomp/t1/') ? 'https://site.test/' + u.slice('https://proxy.test/stomp/t1/'.length) : null;
								`,
								loader: 'js',
							};
						}
						if (args.path === 'longEntryNatives') {
							return {
								contents:
									'export const nativeQuery = function(sel) { return this.__frames ?? []; };',
								loader: 'js',
							};
						}
						if (args.path === 'DOMHooks') {
							return {
								contents:
									'export const nativeElement = { getAttribute: function(name) { return this.attrs?.[name] ?? null; } };',
								loader: 'js',
							};
						}
						return {
							contents: "export const markerPrefix = () => 'data-stomp-';",
							loader: 'js',
						};
					});
				},
			},
		],
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('measuredMemory drops internal/host entries, unroutes page URLs, restores frame src, and prunes shared attribution', async () => {
	const { measuredMemory } = await loadMeasuredMemory();
	const frameEl = {
		localName: 'iframe',
		attrs: {
			id: 'f1',
			src: 'https://proxy.test/stomp/t1/html/child',
			'data-stomp-src': './child.html',
		},
	};
	const fakeGlobal = {
		document: { __frames: [frameEl] },
	};
	const client = {
		global: fakeGlobal,
		parent: fakeGlobal,
		names: { client: '__c' },
	};
	const filter = measuredMemory(client);

	const result = filter({
		bytes: 1000,
		breakdown: [
			{
				bytes: 250,
				attribution: [{ url: 'https://proxy.test/stomp/injectDocument.js' }],
			},
			{
				bytes: 350,
				attribution: [{ scope: 'cross-origin-aggregated', container: null }],
			},
			{
				bytes: 400,
				attribution: [
					{ url: 'https://proxy.test/stomp/bundle.js' },
					{
						url: 'https://proxy.test/stomp/t1/html/child',
						container: {
							id: 'f1',
							src: 'https://proxy.test/stomp/t1/html/child',
						},
					},
				],
			},
		],
	});

	assert.equal(result.bytes, 400);
	assert.equal(result.breakdown.length, 1);
	assert.equal(result.breakdown[0].attribution.length, 1);
	assert.equal(
		result.breakdown[0].attribution[0].url,
		'https://site.test/html/child',
	);
	assert.equal(
		result.breakdown[0].attribution[0].container.src,
		'./child.html',
	);
});
