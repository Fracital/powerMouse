import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function loadObjectURL() {
	const res = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/inject/modules/ObjectURL.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-objecturl-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/dom\/blobLoads$/ }, () => ({
						path: 'blobLoads',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export const blobLoads = new Set();',
						loader: 'js',
					}));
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

test('ObjectURLModule rewrites created blob URLs to real origin, posts BLOB_MINTED, and maps revokes back', async () => {
	const { default: ObjectURLModule } = await loadObjectURL();
	const revoked = [];
	const posted = [];
	const swListeners = [];
	const proxyUrl =
		'blob:https://proxy.test/11111111-2222-3333-4444-555555555555';

	const fakeURL = {
		createObjectURL: () => proxyUrl,
		revokeObjectURL: (u) => {
			revoked.push(u);
		},
	};
	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	const client = {
		isDOM: false,
		directory: '/stomp/t1/',
		scope: '/stomp/',
		controlled: true,
		url: {
			url: new URL('https://site.test/app'),
			directory: '/stomp/t1/',
			codec: { key: 'k1', encode: (s) => s, decode: (s) => s },
			toString: () => 'https://site.test/app',
		},
		global: {
			location: { origin: 'https://proxy.test' },
			URL: fakeURL,
			setTimeout,
		},
		getModule: () => proxyModule,
		routedClient: () => client,
		calledClient: () => null,
		postToWorker: (msg) => posted.push(msg),
		onServiceWorkerMessage: (fn) => swListeners.push(fn),
		nativeFetch: async () => ({ status: 204 }),
	};

	const mod = new ObjectURLModule(client);
	mod.apply();

	const shown = fakeURL.createObjectURL(
		new Blob(['hi'], { type: 'text/plain' }),
	);
	assert.equal(
		shown,
		'blob:https://site.test/11111111-2222-3333-4444-555555555555',
	);
	assert.equal(posted.length, 1);
	assert.equal(swListeners.length, 1);

	fakeURL.revokeObjectURL(shown);
	assert.deepEqual(revoked, [proxyUrl]);
});

test('ObjectURLModule skips cleanly when URL.createObjectURL is missing', async () => {
	const { default: ObjectURLModule } = await loadObjectURL();
	const client = {
		isDOM: false,
		directory: '/stomp/t1/',
		scope: '/stomp/',
		url: {
			url: new URL('https://site.test/app'),
			codec: { key: 'k1' },
		},
		global: {
			location: { origin: 'https://proxy.test' },
			URL: {},
		},
		getModule: () => ({ wrapFunction: (f) => f }),
	};
	const mod = new ObjectURLModule(client);
	assert.doesNotThrow(() => mod.apply());
});
