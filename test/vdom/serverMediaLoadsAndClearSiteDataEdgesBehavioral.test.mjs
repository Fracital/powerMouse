import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let seq = 0;

async function loadModules() {
	const entry = `
		export {
			recordCrossedMedia,
			mediaCrossed,
			registerMediaLoads,
		} from './src/server/mediaLoads.ts';
		export {
			siteDataTypes,
			clearSiteData,
			legacyFileSystemCleared,
		} from './src/server/clearSiteData.ts';
		export { LEGACY_FS_CLEAR } from './src/transport/messages.ts';
		export {
			__dbMap,
			__events,
			__resetAll,
			__setFailStore,
		} from './__stub_deps__';
	`;

	const stubCode = `
		export const __dbMap = new Map();
		export const __events = {
			forgotHosts: [],
			clearedKeys: [],
			unregisteredKeys: [],
		};
		let failStore = false;
		export function __setFailStore(v) {
			failStore = v;
		}
		export function __resetAll() {
			__dbMap.clear();
			__events.forgotHosts.length = 0;
			__events.clearedKeys.length = 0;
			__events.unregisteredKeys.length = 0;
			failStore = false;
		}
		export async function openStoreDB() {
			if (failStore) throw new Error('idb unavailable');
			return {
				async put(_store, value, key) {
					__dbMap.set(key, value);
				},
				async get(_store, key) {
					return __dbMap.get(key);
				},
				transaction() {
					return {
						done: Promise.resolve(),
						store: {
							async openCursor() {
								return null;
							},
						},
					};
				},
				close() {},
			};
		}
		export function jsonAPI(fn) {
			return fn;
		}
		export function forgetAuthorizations(pred) {
			__events.forgotHosts.push(pred);
		}
		export async function clearStorageKey(key) {
			__events.clearedKeys.push(key);
		}
		export const serviceWorkers = {
			async unregisterAll(key) {
				__events.unregisteredKeys.push(key);
			},
		};
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-media-clearsite.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-media-clearsite-deps',
				setup(build) {
					build.onResolve(
						{
							filter:
								/^(\.\.\/storeDB|\.\/Router|\.\/httpAuth|\.\/serviceWorkers|\.\/Storage|\.\/__stub_deps__)$/,
						},
						() => ({
							path: '__stub_deps__',
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: stubCode,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('mediaLoads: hash stripping, IDB fallback, expiry/non-finite rejection, and route registration', async () => {
	const {
		recordCrossedMedia,
		mediaCrossed,
		registerMediaLoads,
		__dbMap,
		__resetAll,
		__setFailStore,
	} = await loadModules();
	__resetAll();

	const realDateNow = Date.now;
	const fakeNow = 1_700_000_000_000;
	Date.now = () => fakeNow;

	try {
		assert.equal(await mediaCrossed('https://host/missing'), false);

		await recordCrossedMedia('https://host/video.mp4#t=10');
		assert.equal(await mediaCrossed('https://host/video.mp4#t=99'), true);
		assert.equal(__dbMap.has('https://host/video.mp4'), true);

		// Fresh IDB entry returns true; expired or non-finite returns false
		__dbMap.set('https://host/from-db', fakeNow - 1000);
		assert.equal(await mediaCrossed('https://host/from-db'), true);

		__dbMap.set(
			'https://host/expired',
			fakeNow - (7 * 24 * 60 * 60 * 1000 + 1),
		);
		assert.equal(await mediaCrossed('https://host/expired'), false);

		__dbMap.set('https://host/nan', Number.NaN);
		assert.equal(await mediaCrossed('https://host/nan'), false);

		// Memory-only still works if store fails
		__setFailStore(true);
		await recordCrossedMedia('https://host/mem-only');
		assert.equal(await mediaCrossed('https://host/mem-only'), true);

		// registerMediaLoads wires /^\/media\/crossed$/
		const router = { routes: new Map() };
		registerMediaLoads(router);
		assert.equal(router.routes.size, 1);
		const [re, handler] = [...router.routes.entries()][0];
		assert.equal(re.test('/media/crossed'), true);
		assert.equal(re.test('/media/other'), false);
		assert.equal(await handler('https://host/video.mp4'), true);
		assert.equal(await handler('https://host/nope'), false);
	} finally {
		Date.now = realDateNow;
	}
});

test('clearSiteData: quoted header parsing, cookies/auth clearing, storage/sw/legacyFS broadcast', async () => {
	const {
		siteDataTypes,
		clearSiteData,
		legacyFileSystemCleared,
		LEGACY_FS_CLEAR,
		__events,
		__resetAll,
	} = await loadModules();
	__resetAll();

	assert.deepEqual([...siteDataTypes(null)], []);
	assert.deepEqual([...siteDataTypes('')], []);
	assert.deepEqual([...siteDataTypes('cookies, storage')], []);
	assert.deepEqual(
		[...siteDataTypes(' "cookies" , "storage", "bad"quote", "*" ')],
		['cookies', 'storage', '*'],
	);

	const publicSuffix = (host) => {
		const parts = host.split('.');
		return parts[parts.length - 1];
	};

	const clearedCookies = [];
	const cookies = {
		async clearSite(url, partitionKey) {
			clearedCookies.push({ origin: url.origin, partitionKey });
		},
	};
	const storage = { localStorage: {}, sessionStorage: {} };

	// "cookies" clears cookies and auth cache for registrable domain + subdomains only
	await clearSiteData(
		new Set(['cookies']),
		new URL('https://sub.app.example/path'),
		'^https://top.example',
		'https://top.example',
		cookies,
		storage,
		publicSuffix,
	);
	assert.deepEqual(clearedCookies, [
		{ origin: 'https://sub.app.example', partitionKey: 'https://top.example' },
	]);
	assert.equal(__events.forgotHosts.length, 1);
	const pred = __events.forgotHosts[0];
	assert.equal(pred('app.example'), true);
	assert.equal(pred('a.app.example'), true);
	assert.equal(pred('badapp.example'), false);
	assert.equal(__events.clearedKeys.length, 0);

	// "*" clears cookies + storage + SW + broadcasts LEGACY_FS_CLEAR
	const prevClients = globalThis.clients;
	const sent = [];
	globalThis.clients = {
		async matchAll() {
			return [
				{
					postMessage(msg) {
						sent.push(msg);
						queueMicrotask(() =>
							legacyFileSystemCleared(msg[LEGACY_FS_CLEAR].id),
						);
					},
				},
			];
		},
	};

	try {
		await clearSiteData(
			new Set(['*']),
			new URL('https://app.example/'),
			'',
			undefined,
			cookies,
			storage,
			publicSuffix,
		);
		assert.equal(clearedCookies.length, 2);
		assert.deepEqual(__events.clearedKeys, ['https://app.example']);
		assert.deepEqual(__events.unregisteredKeys, ['https://app.example']);
		assert.equal(sent.length, 1);
		assert.equal(sent[0][LEGACY_FS_CLEAR].key, 'https://app.example');

		// Invalid legacyFileSystemCleared calls are safe no-ops
		legacyFileSystemCleared(undefined);
		legacyFileSystemCleared(null);
		legacyFileSystemCleared('unknown-id');

		// All windows throwing on postMessage resolves immediately without hanging
		globalThis.clients = {
			async matchAll() {
				return [
					{
						postMessage() {
							throw new Error('gone');
						},
					},
				];
			},
		};
		await clearSiteData(
			new Set(['storage']),
			new URL('https://app.example/'),
			'',
			undefined,
			cookies,
			storage,
			publicSuffix,
		);
	} finally {
		globalThis.clients = prevClients;
	}
});
