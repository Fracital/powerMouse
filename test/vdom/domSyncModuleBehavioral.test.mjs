import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSyncModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as SyncModule, beaconInURL, WRITE_BUDGET, BEACON_QUOTA } from './src/inject/dom/modules/Sync.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
				export { getSourceLoader } from './src/functionSource';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				globalThis.__cookieStore = '';
				globalThis.__cookieWrites = [];
				globalThis.__beacons = [];
				if (typeof globalThis.Document === 'undefined') {
					globalThis.Document = class Document {};
				}
				Object.defineProperty(globalThis.Document.prototype, 'cookie', {
					configurable: true,
					get() { return globalThis.__cookieStore; },
					set(v) { globalThis.__cookieWrites.push(v); },
				});
				if (!globalThis.document) {
					globalThis.document = new globalThis.Document();
				}
				if (!globalThis.location) {
					globalThis.location = {
						href: 'https://proxy.example/stomp/html/a',
						toString() { return this.href; },
					};
				}
				if (!globalThis.navigator) {
					globalThis.navigator = {};
				}
				globalThis.navigator.sendBeacon = (url, body) => {
					globalThis.__beacons.push({ url, body });
					return true;
				};
			`,
		},
		plugins: [
			{
				name: 'sync-stubs',
				setup(build) {
					const stubs = [
						[/base64$/, 'base64'],
						[/encodeCookie$/, 'encodeCookie'],
						[/functionSource$/, 'functionSource'],
						[/routeURL$/, 'routeURL'],
						[/StompURL$/, 'StompURL'],
						[/syncHeaders$/, 'syncHeaders'],
						[/transport\/messages$/, 'messages'],
						[/Module$/, 'Module'],
						[/ResourceTiming$/, 'ResourceTiming'],
						[/nativeErrors$/, 'nativeErrors'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							base64: `
								export function encodeBase64(bytes) { return Buffer.from(bytes).toString('base64'); }
								export function decodeBase64(str) { return Uint8Array.from(Buffer.from(str, 'base64')); }
							`,
							encodeCookie: `
								export function decodeCookie(v) { return decodeURIComponent(v); }
								export function joinAnswer(cookies, id) {
									for (const part of cookies.split(';')) {
										const trimmed = part.trim();
										const eq = trimmed.indexOf('=');
										if (eq === -1) continue;
										const k = trimmed.slice(0, eq);
										const v = trimmed.slice(eq + 1);
										if (k === id) return { names: [k], value: v };
									}
									return null;
								}
							`,
							functionSource: `
								let loader = null;
								export function setSourceLoader(fn) { loader = fn; }
								export function getSourceLoader() { return loader; }
							`,
							routeURL: `export function queueXHR() { return 'https://proxy.example/stomp/xhr'; }`,
							StompURL: `export default class StompURL {}`,
							syncHeaders: `
								export function headersRecord(h) {
									if (!h) return {};
									return { ...h };
								}
							`,
							messages: `
								export const SW_KICK = '__kick:';
								export const SYNC_KICK_MS = 5000;
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ResourceTiming: `export default class ResourceTimingModule {}`,
							nativeErrors: `export const withStack = (err) => err;`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
								export function partAtHand() { return null; }
							`,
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

test('SyncModule beaconInURL, syncFrozen guards, and syncRelay delegation', async () => {
	const {
		SyncModule,
		beaconInURL,
		WRITE_BUDGET,
		BEACON_QUOTA,
		setDeferredImpl,
		getSourceLoader,
	} = await loadSyncModule();
	assert.ok(WRITE_BUDGET < BEACON_QUOTA);

	globalThis.__beacons = [];
	assert.equal(beaconInURL('https://proxy.example/b?x=1'), true);
	assert.equal(globalThis.__beacons.length, 1);
	assert.equal(beaconInURL('x'.repeat(1024 * 1024 + 1)), false);

	setDeferredImpl((name) => {
		if (name === 'syncRelay') {
			return (_c, data) => ({
				text: 'relayed:' + data.url,
				init: { status: 200 },
				url: data.url,
			});
		}
		throw new Error('unexpected deferred: ' + name);
	});

	const client = {
		controlled: true,
		syncFrozen: true,
		syncAnswers: false,
		directory: '/stomp/',
		scope: '/stomp/',
		baseURI: new URL('https://proxy.example/stomp/'),
		url: 'https://a.example/page',
		codec: { encode: (s) => encodeURIComponent(s) },
		global: globalThis,
		getModule: () => null,
	};
	const sync = new SyncModule(client);
	sync.apply();
	assert.equal(getSourceLoader(), null);

	assert.equal(sync.tryJsonAPI(WRITE_BUDGET, '/stomp/getItem', 'k'), null);
	assert.throws(() => sync.jsonAPI('/stomp/getItem', 'k'), RangeError);

	const res = sync.fetch('https://proxy.example/stomp/x', {}, false);
	assert.equal(await res.text(), 'relayed:https://proxy.example/stomp/x');
});

test('SyncModule sends JSON API request in URL beacon, reads and clears answer cookie', async () => {
	const { SyncModule, getSourceLoader } = await loadSyncModule();
	globalThis.__beacons = [];
	globalThis.__cookieWrites = [];
	globalThis.__cookieStore = '';

	const origSend = globalThis.navigator.sendBeacon;
	globalThis.navigator.sendBeacon = (url, body) => {
		globalThis.__beacons.push({ url, body });
		const q = new URL(url).searchParams.get('r');
		const req = JSON.parse(decodeURIComponent(q));
		const reply = {
			text: JSON.stringify({ ok: true, url: req.data.url }),
			init: { status: 200 },
			url: req.data.url,
		};
		globalThis.__cookieStore = `${req.id}=${encodeURIComponent(JSON.stringify(reply))}`;
		return true;
	};
	try {
		const timingMod = {};
		const client = {
			controlled: true,
			syncFrozen: false,
			syncAnswers: false,
			directory: '/stomp/',
			scope: '/stomp/',
			baseURI: new URL('https://proxy.example/stomp/'),
			url: 'https://a.example/page',
			codec: { encode: (s) => encodeURIComponent(s) },
			global: globalThis,
			getModule: (Mod) =>
				Mod.name === 'ResourceTimingModule' ? timingMod : null,
		};
		const sync = new SyncModule(client);
		sync.apply();
		assert.equal(typeof timingMod.askKeptLoads, 'function');
		assert.equal(typeof getSourceLoader(), 'function');

		const answer = sync.jsonAPI('https://proxy.example/stomp/ping', 'a', 1);
		assert.deepEqual(answer, {
			ok: true,
			url: 'https://proxy.example/stomp/ping',
		});
		assert.equal(globalThis.__beacons.length, 1);
		assert.equal(globalThis.__beacons[0].body, undefined);
		assert.equal(globalThis.__cookieWrites.length, 1);
		assert.match(globalThis.__cookieWrites[0], /SameSite=None; Secure/);
	} finally {
		globalThis.navigator.sendBeacon = origSend;
	}
});
