import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ObjectURLModule } from './src/inject/modules/ObjectURL.ts';
				export { default as OriginFromModule } from './src/inject/modules/OriginFrom.ts';
				export { originFromParts } from './src/inject/originFromParts';
				export { blobRouteFn } from './src/routeURL';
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
				name: 'objurl-origin-stubs',
				setup(build) {
					const stubs = [
						[/routeURL$/, 'routeURL'],
						[/transport\/messages$/, 'messages'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/workerBlobs$/, 'workerBlobs'],
						[/\.\/Proxy$/, 'Proxy'],
						[/Unroute$/, 'Unroute'],
						[/originFromParts$/, 'originFromParts'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `
								let blobRoute = null;
								export let blobRouteFn = () => blobRoute;
								export function isDocumentKind(k) { return k === 'html'; }
								export function pageBlobURL(u) { return u.replace('https://proxy.example', 'https://a.example'); }
								export function proxyBlobURL(u) { return u.replace('https://a.example', 'https://proxy.example'); }
								export function setBlobOrigins() {}
								export function setBlobRoute(fn) { blobRoute = fn; }
							`,
							messages: `
								export const BLOB_ASK = 'blobAsk';
								export const BLOB_MINTED = 'blobMinted';
							`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `export class LazyMap extends Map {}`,
							workerBlobs: `
								const table = new Map();
								export const mintedURLs = new Set();
								export const PRIVATE_URL_MS = 1000;
								export function blobTable() { return new Map(); }
								export function isBlob(v) { return v instanceof Blob; }
								export function recordBlob(url, blob) { table.set(url, blob); }
								export function forgetBlob(url) { table.delete(url); }
								export function blobOf(url) { return table.get(url); }
							`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function realmOrigin() { return 'https://proxy.example'; }`,
							originFromParts: `export const originFromParts = { answer: null };`,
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

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('ObjectURLModule rewrites blob URLs to real origin, routes script/css blobs, and revokes via proxy form', async () => {
	const { ObjectURLModule, blobRouteFn } = await loadModules();
	let nextId = 1;
	const revoked = [];
	const fetched = [];
	const posted = [];
	const timers = [];

	class FakeURL {
		static createObjectURL() {
			return `blob:https://proxy.example/uuid-${nextId++}`;
		}
		static revokeObjectURL(u) {
			revoked.push(u);
		}
	}
	const client = {
		isDOM: true,
		controlled: true,
		global: {
			URL: FakeURL,
			setTimeout: (fn) => timers.push(fn),
		},
		url: {
			url: new URL('https://a.example/page'),
			directory: '/stomp/',
			codec: { key: 'k', encode: (s) => encodeURIComponent(s) },
			toString: () => 'https://a.example/page',
		},
		directory: '/stomp/',
		routedClient: () => client,
		calledClient: () => null,
		onServiceWorkerMessage() {},
		postToWorker: (msg) => posted.push(msg),
		nativeFetch: async (url, init) => {
			fetched.push({ url, init });
			return { status: 204 };
		},
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new ObjectURLModule(client).apply();

	const blob = new Blob(['console.log(1)'], { type: 'text/javascript' });
	const pageUrl = FakeURL.createObjectURL(blob);
	assert.equal(pageUrl, 'blob:https://a.example/uuid-1');
	assert.equal(posted.length, 1);
	assert.equal(posted[0].blobMinted.url, 'blob:https://proxy.example/uuid-1');

	// Script route mints a private copy and hands bytes to the worker
	const routed = blobRouteFn()(
		'js:generic',
		'blob:https://proxy.example/uuid-1',
		pageUrl,
	);
	assert.match(routed, /^\/stomp\/blob~js~uuid-2\//);
	assert.equal(fetched.length, 1);
	assert.equal(fetched[0].url, 'https://proxy.example/stomp/blob~bytes/uuid-2');

	// Revoke uses proxy form and schedules private copy revocation
	FakeURL.revokeObjectURL(pageUrl);
	assert.deepEqual(revoked, ['blob:https://proxy.example/uuid-1']);
	assert.equal(timers.length, 1);
	timers[0]();
	assert.deepEqual(revoked, [
		'blob:https://proxy.example/uuid-1',
		'blob:https://proxy.example/uuid-2',
	]);

	// Foreign unminted blob URL becomes opaque blob:null/<uuid>
	assert.equal(
		blobRouteFn()(
			'js:generic',
			'blob:https://proxy.example/other',
			'blob:https://proxy.example/other',
		),
		'blob:null/other',
	);
});

test('OriginFromModule lazily delegates Origin.from() to originFromParts.answer', async () => {
	const { OriginFromModule, originFromParts } = await loadModules();
	let factoryCalls = 0;
	originFromParts.answer = () => () => {
		factoryCalls++;
		return (_target, _that, args) => ({ origin: 'emulated:' + args[0] });
	};
	class FakeOrigin {
		static from(v) {
			return { origin: 'native:' + v };
		}
	}
	const client = {
		global: { Origin: FakeOrigin },
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};
	new OriginFromModule(client).apply();
	assert.equal(factoryCalls, 0);
	assert.deepEqual(FakeOrigin.from('x'), { origin: 'emulated:x' });
	assert.deepEqual(FakeOrigin.from('y'), { origin: 'emulated:y' });
	assert.equal(factoryCalls, 1);
});
