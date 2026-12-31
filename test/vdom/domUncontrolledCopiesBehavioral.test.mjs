import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { uncontrolledCopies } from './src/inject/dom/uncontrolledCopies.ts';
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
				name: 'uc-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/\.\.\/routeURL$/, 'routeURL'],
						[/\.\.\/modules\/Fetch$/, 'Fetch'],
						[/\.\.\/modules\/Proxy$/, 'Proxy'],
						[/\.\.\/modules\/Unroute$/, 'Unroute'],
						[/\.\.\/ownCollections$/, 'ownCollections'],
						[/\.\/blobLoads$/, 'blobLoads'],
						[/\.\/deferred$/, 'deferred'],
						[/\.\/loadGrants$/, 'loadGrants'],
						[/\.\/modules\/DOMHooks$/, 'DOMHooks'],
						[/\.\/modules\/MutationObserver$/, 'MutationObserver'],
						[/\.\/sealedCopies$/, 'sealedCopies'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `export function proxyBlobURL(u) { return u; }`,
							Fetch: `
								export function opaqueCopy() {}
								export function opaqueMarked() { return false; }
							`,
							Proxy: `export function usePrototype(_p, fn) { return fn(); }`,
							Unroute: `
								export function scopePrefix() { return 'https://proxy.test/stomp/'; }
								export function unrouteURL(_c, u) { return u; }
							`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							blobLoads: `
								export const blobLoads = new Map();
								export const opaqueCopies = new WeakSet();
							`,
							deferred: `export function deferred() { return () => null; }`,
							loadGrants: `
								export async function loadFetch(_c, url) {
									return new Response('bytes', { headers: { 'content-type': 'text/plain' } });
								}
								export function loadSource() { return null; }
							`,
							DOMHooks: `
								export class CustomElement {}
								export const nativeElement = {
									setAttribute() {},
									removeAttribute() {},
									getAttribute() { return null; },
									addEventListener() {},
								};
							`,
							MutationObserver: `export function hookWrite(_el, fn) { return fn(); }`,
							sealedCopies: `export async function sealedURL() { return null; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('uncontrolledCopies manages copy maps, releases object URLs, and gates copyRules on uncontrolled()', async () => {
	const { uncontrolledCopies } = await loadModule();

	let isUncontrolled = false;
	const revoked = [];
	const created = [];
	let ownerNodeCalls = 0;

	const api = uncontrolledCopies({
		moduleClient: {
			styleElement: () => null,
			global: {},
		},
		realm: {
			document: {},
			URL,
			Response,
		},
		NativeBlob: Blob,
		uncontrolled: () => isUncontrolled,
		isRoute: (v) => v.startsWith('https://proxy.test/stomp/'),
		placeLoad: () => {},
		sealerNatives: {},
		sheetMarks: new WeakMap(),
		natives: {
			createObjectURL: () => {
				const url = `blob:https://proxy.test/${created.length + 1}`;
				created.push(url);
				return url;
			},
			revokeObjectURL: (u) => revoked.push(u),
			createElement: () => ({}),
			isConnected: () => true,
			nativeDeclaration: {
				setProperty() {},
				getPropertyValue: () => '',
				getPropertyPriority: () => '',
				item: () => '',
				length: () => 0,
			},
			stopImmediate() {},
			nativeQuery: () => null,
			scriptAsync: undefined,
			ruleText: () => '',
			nativeRules: {
				sheet: { insert() {}, delete() {} },
				group: { insert() {}, delete() {} },
			},
			ruleStyle: () => ({}),
			keyframeStyle: undefined,
			ownerNode: () => {
				ownerNodeCalls++;
				return null;
			},
		},
	});

	assert.ok(api.copies instanceof WeakMap);
	assert.equal(typeof api.release, 'function');
	assert.equal(typeof api.placeCopy, 'function');
	assert.equal(typeof api.copyInline, 'function');
	assert.equal(typeof api.copySheet, 'function');
	assert.equal(typeof api.copyRules, 'function');

	// release() revokes all made object URLs stored for an element+attribute
	const el = {};
	const map = new Map();
	api.copies.set(el, map);
	const copyState = {
		routed: 'https://proxy.test/stomp/tab1/binary/x',
		url: 'blob:https://proxy.test/1',
		made: ['blob:https://proxy.test/1', 'blob:https://proxy.test/2'],
	};
	map.set('src', copyState);
	api.release(copyState);
	assert.deepEqual(revoked, [
		'blob:https://proxy.test/1',
		'blob:https://proxy.test/2',
	]);
	assert.deepEqual(copyState.made, []);

	// copyRules() is a no-op when controlled
	const sheet = { cssRules: [] };
	api.copyRules(sheet);
	await Promise.resolve();
	assert.equal(ownerNodeCalls, 0);

	// copyRules() deduplicates repeated writes within one task when uncontrolled
	isUncontrolled = true;
	api.copyRules(sheet);
	api.copyRules(sheet);
	await Promise.resolve();
	assert.equal(ownerNodeCalls, 1);
});
