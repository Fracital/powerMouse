import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadServiceWorkers() {
	const outDir = join(
		tmpdir(),
		`stomp-sw-api-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'serviceWorkers.mjs');
	await esbuild.build({
		entryPoints: ['src/server/serviceWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function installFakeIDB() {
	const prev = globalThis.indexedDB;
	const stores = new Map();
	const ensure = (n) => {
		if (!stores.has(n)) stores.set(n, new Map());
		return stores.get(n);
	};
	const makeReq = (result) => {
		const req = { result, error: null, onsuccess: null, onerror: null };
		queueMicrotask(() => req.onsuccess?.({ target: req }));
		return req;
	};
	globalThis.indexedDB = {
		open: () => {
			const db = {
				objectStoreNames: { contains: (n) => stores.has(n) },
				createObjectStore: (n) => {
					ensure(n);
					return {};
				},
				transaction: (names) => {
					const name = Array.isArray(names) ? names[0] : names;
					const data = ensure(name);
					const tx = {
						done: Promise.resolve(),
						oncomplete: null,
						onerror: null,
						onabort: null,
						objectStore: () => ({
							get: (k) => makeReq(data.get(k)),
							getAll: () => makeReq([...data.values()]),
							put: (v, k) => {
								data.set(k, v);
								return makeReq(k);
							},
							delete: (k) => {
								data.delete(k);
								return makeReq(undefined);
							},
							openCursor: () => makeReq(null),
						}),
					};
					queueMicrotask(() => tx.oncomplete?.({ target: tx }));
					return tx;
				},
				close: () => {},
			};
			const openReq = {
				result: db,
				error: null,
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
			};
			queueMicrotask(() => {
				openReq.onupgradeneeded?.({ target: openReq });
				openReq.onsuccess?.({ target: openReq });
			});
			return openReq;
		},
	};
	return () => {
		if (prev === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prev;
	};
}

test('server serviceWorkers: api() registration security and state validation', async () => {
	const restoreIDB = installFakeIDB();
	const { mod, cleanup } = await loadServiceWorkers();
	try {
		const sw = new mod.ServiceWorkers();
		sw.setEnvironment({
			describe: () => null,
			host: () => undefined,
		});
		const noop = () => {};
		const sender = (url) => {
			const u = new URL(url);
			return {
				url: u.href,
				origin: u.origin,
				clientId: 'c1',
				directory: '/stomp/d1/',
				partition: '',
			};
		};

		// Empty getRegistrations / getRegistration
		assert.deepEqual(
			await sw.api(
				sender('https://app.example/'),
				'getRegistrations',
				{},
				noop,
			),
			[],
		);
		assert.equal(
			await sw.api(
				sender('https://app.example/'),
				'getRegistration',
				{ url: 'https://app.example/page' },
				noop,
			),
			null,
		);

		// Non-secure http origin rejected with SecurityError
		await assert.rejects(
			() =>
				sw.api(
					sender('http://app.example/'),
					'register',
					{
						scriptURL: 'http://app.example/sw.js',
						scope: 'http://app.example/',
					},
					noop,
				),
			(err) => err instanceof mod.ApiError && err.errorName === 'SecurityError',
		);

		// Cross-origin scriptURL rejected with SecurityError
		await assert.rejects(
			() =>
				sw.api(
					sender('https://app.example/'),
					'register',
					{
						scriptURL: 'https://other.example/sw.js',
						scope: 'https://app.example/',
					},
					noop,
				),
			(err) => err instanceof mod.ApiError && err.errorName === 'SecurityError',
		);

		// Cross-origin scope rejected with SecurityError
		await assert.rejects(
			() =>
				sw.api(
					sender('https://app.example/'),
					'register',
					{
						scriptURL: 'https://app.example/sw.js',
						scope: 'https://other.example/',
					},
					noop,
				),
			(err) => err instanceof mod.ApiError && err.errorName === 'SecurityError',
		);

		// Secure localhost passes secure-context check and hits missing host InvalidStateError
		await assert.rejects(
			() =>
				sw.api(
					sender('http://localhost/'),
					'register',
					{
						scriptURL: 'http://localhost/sw.js',
						scope: 'http://localhost/',
					},
					noop,
				),
			(err) =>
				err instanceof mod.ApiError && err.errorName === 'InvalidStateError',
		);

		// update / navigationPreload on unknown registration throw InvalidStateError
		await assert.rejects(
			() =>
				sw.api(
					sender('https://app.example/'),
					'update',
					{ scope: 'https://app.example/' },
					noop,
				),
			(err) =>
				err instanceof mod.ApiError && err.errorName === 'InvalidStateError',
		);
		// preload / unregister / unknown method validation
		await assert.rejects(
			() =>
				sw.api(
					sender('https://app.example/'),
					'preload',
					{ scope: 'https://app.example/', op: 'getState' },
					noop,
				),
			(err) =>
				err instanceof mod.ApiError && err.errorName === 'InvalidStateError',
		);
		assert.equal(
			await sw.api(
				sender('https://app.example/'),
				'unregister',
				{ scope: 'https://app.example/' },
				noop,
			),
			false,
		);
		await assert.rejects(
			() => sw.api(sender('https://app.example/'), 'bogusMethod', {}, noop),
			(err) =>
				err instanceof mod.ApiError && err.errorName === 'NotSupportedError',
		);
	} finally {
		cleanup();
		restoreIDB();
	}
});
