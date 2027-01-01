import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('server/rewrites helpers cover bodyLength, getMime, withRefreshMeta, statusEmpty, and unknown-id guards', async () => {
	const mod = await loadModule('src/server/rewrites.ts');

	assert.deepEqual(mod.statusEmpty, [101, 204, 205, 304]);

	// bodyLength: ASCII, 2-byte, 4-byte surrogate pair, lone surrogate (3 bytes), Blob, ArrayBuffer, view, stream.
	assert.equal(mod.bodyLength('hello'), 5);
	assert.equal(mod.bodyLength('caf\u00e9'), 5);
	assert.equal(mod.bodyLength('\u{1f600}'), 4);
	assert.equal(mod.bodyLength('\ud800'), 3);
	assert.equal(mod.bodyLength(new Blob(['abc'])), 3);
	assert.equal(mod.bodyLength(new ArrayBuffer(7)), 7);
	assert.equal(mod.bodyLength(new Uint8Array(10).subarray(2, 6)), 4);
	assert.equal(mod.bodyLength(new ReadableStream()), null);

	// getMime: essence trimming, lowercasing, parameter stripping.
	assert.equal(mod.getMime(' Text/HTML ; charset=utf-8 '), 'text/html');
	assert.equal(mod.getMime('application/json'), 'application/json');
	assert.equal(mod.getMime(''), '');

	// withRefreshMeta: standards mode placement after doctype (with optional BOM) and escaping.
	assert.equal(
		mod.withRefreshMeta(
			'\uFEFF <!DOCTYPE html><html></html>',
			'0;url=https://a.test/?x=1&y="2"<3',
		),
		'\uFEFF <!DOCTYPE html><meta http-equiv="refresh" content="0;url=https://a.test/?x=1&amp;y=&quot;2&quot;&lt;3"><html></html>',
	);
	assert.equal(
		mod.withRefreshMeta('<p>hi</p>', '5'),
		'<meta http-equiv="refresh" content="5"><p>hi</p>',
	);

	// Unknown-id lifecycle helpers are safe no-ops.
	mod.abortRequest('missing-id');
	mod.abortRequest(null);
	mod.stopNavigation('https://proxy.example/missing');
	mod.stopNavigation(123);
	mod.navigationSent('https://proxy.example/missing');
	mod.hardLoadEnded('missing-client');
	mod.bundleRequested('missing-client');
});

test('server/createServer covers slotHome, addressCodec, addressHub, and servedSealedCodec', async () => {
	const store = new Map();
	globalThis.__csTest = { store };
	try {
		const mod = await loadModule('src/server/createServer.ts', {
			'../storeDB': `export const isQuotaExceededError = () => false;
			export const registerQuotaReclaimer = () => {};
			export async function openStoreDB(_name, _ver, opts) {
				if (opts && opts.upgrade) opts.upgrade({
					objectStoreNames: { contains: () => false },
					createObjectStore() {},
				});
				return {
					get: async (_store, key) => globalThis.__csTest.store.get(key),
					put: async (_store, val, key) => globalThis.__csTest.store.set(key, val),
					delete: async (_store, key) => globalThis.__csTest.store.delete(key),
				};
			}`,
		});
		const { sealedFromHost } = await loadModule('src/config.ts');

		// slotHome preference order.
		assert.equal(
			mod.slotHome({
				sites: { home: 'https://home.test', hub: 'https://hub.test' },
			}),
			'https://home.test',
		);
		assert.equal(
			mod.slotHome({ sites: { hub: 'https://hub.test' } }),
			'https://hub.test',
		);
		assert.equal(mod.slotHome({}), undefined);

		// addressCodec and addressHub lookups.
		assert.equal(await mod.addressCodec('/stomp/none/'), undefined);
		assert.equal(await mod.addressHub('/stomp/none/'), undefined);
		store.set('controller:/stomp/a/', {
			codec: 'xor',
			hub: 'https://hub.test',
		});
		store.set('controller:/stomp/bad/', { codec: 'not-a-codec', hub: 123 });
		assert.equal(await mod.addressCodec('/stomp/a/'), 'xor');
		assert.equal(await mod.addressHub('/stomp/a/'), 'https://hub.test');
		assert.equal(await mod.addressCodec('/stomp/bad/'), undefined);
		assert.equal(await mod.addressHub('/stomp/bad/'), undefined);

		// servedSealedCodec checks codecKey entries only for sealedFromHost codecs.
		assert.equal(await mod.servedSealedCodec(), false);
		const sealed = ['generic', 'xor', 'aes', 'base64', 'siv'].find((c) =>
			sealedFromHost(c),
		);
		if (sealed) {
			store.set(`codecKey:${sealed}`, new Uint8Array(16));
			assert.equal(await mod.servedSealedCodec(), true);
		}
	} finally {
		delete globalThis.__csTest;
	}
});
