import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entry, stubs = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('responseDocuments stores and resolves response URLs for Document and child nodes', async () => {
	const { responseURLs, responseURLOf } = await loadBundle(
		'src/inject/dom/responseDocuments.ts',
	);

	assert.equal(responseURLOf(null), null);
	assert.equal(responseURLOf(undefined), null);

	const doc = { nodeType: 9 };
	const child = { nodeType: 1, ownerDocument: doc };
	const otherDoc = { nodeType: 9 };
	const otherChild = { nodeType: 3, ownerDocument: otherDoc };

	assert.equal(responseURLOf(doc), null);
	assert.equal(responseURLOf(child), null);

	responseURLs.set(doc, 'https://data.example/report.xml');
	assert.equal(responseURLOf(doc), 'https://data.example/report.xml');
	assert.equal(responseURLOf(child), 'https://data.example/report.xml');
	assert.equal(responseURLOf(otherDoc), null);
	assert.equal(responseURLOf(otherChild), null);
});

test('siteWindows handles foreignWindow, framedOf filtering, topOpenerSameOrigin, activationType, and currentEntry', async () => {
	const { foreignWindow, siteWindows } = await loadBundle(
		'src/inject/dom/siteWindows.ts',
		{
			'../../config': 'export const SITE_FOCUS = "__focus";',
			'../../partition': 'export function parseNestedMark() { return null; }',
			'../../rewriteHTML': 'export function nestedMarkOf() { return null; }',
			'../../slotShare':
				'export function slotLibraryName(n) { return n + "_s"; }',
			'../../version': 'export const BUILD = "test";',
			'../modules/Proxy': 'export function catchRequiredArguments() {}',
			'./deferred': 'export function deferred() { return () => null; }',
			'./modules/Context': `
				export function invalidTargetOrigin() { return new Error('bad origin'); }
				export function isWindow() { return false; }
				export function standInKey() { return null; }
			`,
			'./modules/MutationObserver':
				'export function markerPrefix() { return "m:"; }',
			'./pool':
				'export const Pool = { MarkDocument: 0, Mark: 1, SlotShared: 2 };',
			'./sandbox': `
				export function pageSandbox() { return null; }
				export function sandboxTokens() { return new Set(); }
			`,
		},
	);

	assert.equal(foreignWindow(Object.create(null)), true);
	assert.equal(foreignWindow({}), false);

	const sw = siteWindows();

	// framedOf validates HopPolicy tuples and drops malformed entries.
	assert.equal(sw.framedOf({ scriptFacts: {} }), null);
	assert.deepEqual(
		sw.framedOf({
			scriptFacts: {
				framed: {
					policies: [
						[
							'frame-ancestors',
							['https://a.example'],
							'enforce',
							'https://a.example',
						],
						['bad', [123], 'enforce', 'x'],
						['bad2', ['x'], 'unknown', 'x'],
					],
					ancestors: ['https://a.example'],
				},
			},
		}),
		{
			policies: [
				[
					'frame-ancestors',
					['https://a.example'],
					'enforce',
					'https://a.example',
				],
			],
			ancestors: ['https://a.example'],
		},
	);

	// topOpenerSameOrigin checks slotMark, own coop, and recurses to proxiedTop.
	const selfTop = {};
	assert.equal(
		sw.topOpenerSameOrigin({
			global: selfTop,
			proxiedTop: selfTop,
			slotMark: null,
			scriptFacts: { coop: ['same-origin', ''] },
		}),
		true,
	);
	assert.equal(
		sw.topOpenerSameOrigin({
			global: selfTop,
			proxiedTop: selfTop,
			slotMark: { topOpenerSameOrigin: true },
			scriptFacts: { coop: ['unsafe-none', ''] },
		}),
		true,
	);
	const childGlobal = {};
	const parentClient = {
		global: selfTop,
		proxiedTop: selfTop,
		slotMark: null,
		scriptFacts: { coop: ['same-origin', ''] },
	};
	assert.equal(
		sw.topOpenerSameOrigin({
			global: childGlobal,
			proxiedTop: { __c: parentClient },
			names: { client: '__c' },
		}),
		true,
	);

	// activationType and currentEntry read Navigation API getters safely.
	const navProto = {
		get activation() {
			return { navigationType: 'reload' };
		},
		get currentEntry() {
			return { key: 'k1', id: 'id1' };
		},
	};
	const mockGlobal = {
		navigation: Object.create(navProto),
		NavigationActivation: {
			prototype: {
				get navigationType() {
					return this.navigationType;
				},
			},
		},
		NavigationHistoryEntry: {
			prototype: {
				get key() {
					return this.key;
				},
				get id() {
					return this.id;
				},
			},
		},
		location: {
			get href() {
				return 'https://example.com/p';
			},
		},
	};
	assert.equal(sw.activationType({}), null);
	assert.equal(sw.currentEntry({}), null);
	assert.deepEqual(sw.currentEntry(mockGlobal)(), {
		key: 'k1',
		id: 'id1',
		url: 'https://example.com/p',
	});
});
