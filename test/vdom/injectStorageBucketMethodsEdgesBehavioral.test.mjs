import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadStorageBucketMethods() {
	const entry = path.join(ROOT, 'src/inject/storageBucketMethods.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function makeHarness({
	opaque = false,
	storageKey = 'https://a.example',
} = {}) {
	const store = new Map();
	const idbStore = new Map();
	const manager = { tag: 'mgr' };

	function makeBucket(real) {
		return {
			_real: real,
			get indexedDB() {
				return { real };
			},
		};
	}

	const nativeOpen = async (real) => {
		if (real === '') throw new TypeError("'' is not a valid name");
		let b = store.get(real);
		if (!b) {
			b = makeBucket(real);
			store.set(real, b);
		}
		return b;
	};
	const nativeKeys = async () => [...store.keys()];
	const nativeDelete = async (real) => {
		store.delete(real);
	};
	const nativeName = function () {
		return this._real;
	};

	const ctx = {
		storageKey: () => storageKey,
		opaque: () => opaque,
		isManager: (that) => that === manager,
		nativeOpen,
		named: () => {},
		idbGet: function () {
			return this.indexedDB;
		},
		databasesOf: async function () {
			const name = idbStore.get(this.real);
			return name ? [{ name }] : [];
		},
		openDatabase: function (dbName) {
			const req = {
				result: { close: () => {} },
				onsuccess: null,
				onerror: null,
			};
			queueMicrotask(() => {
				idbStore.set(this.real, dbName);
				req.onsuccess?.();
			});
			return req;
		},
		charCodeAt: String.prototype.charCodeAt,
		pow: Math.pow,
		Words: Int32Array,
		NativePromise: Promise,
		promiseThen: Promise.prototype.then,
		NativeMap: Map,
		DOMException,
		TypeError,
	};

	return {
		ctx,
		manager,
		store,
		idbStore,
		nativeOpen,
		nativeKeys,
		nativeDelete,
		nativeName,
	};
}

test('src/inject/storageBucketMethods.ts isolates short and long bucket names per site', async () => {
	const { bucketMethods } = await loadStorageBucketMethods();
	const h = makeHarness({ storageKey: 'https://site-a.example' });
	const m = bucketMethods(h.ctx);

	const b1 = await m.open(h.nativeOpen, h.manager, ['zeta']);
	const b2 = await m.open(h.nativeOpen, h.manager, ['alpha']);
	assert.equal(m.name(h.nativeName, b1, []), 'zeta');
	assert.equal(m.name(h.nativeName, b2, []), 'alpha');

	// Long name (> 63 - 24 = 39 chars) hashes with '_' separator and records in IDB
	const longName = `bucket-${'x'.repeat(50)}`;
	const bLong = await m.open(h.nativeOpen, h.manager, [longName]);
	assert.ok(bLong._real.length > 24);
	assert.equal(bLong._real[24], '_');
	assert.equal(m.name(h.nativeName, bLong, []), longName);
	assert.equal(h.idbStore.get(bLong._real), `#${longName}`);

	// Add a foreign bucket that must stay invisible to site-a
	h.store.set('zzzzzzzzzzzzzzzzzzzzzzzzforeign', {
		_real: 'zzzzzzzzzzzzzzzzzzzzzzzzforeign',
	});

	const listed = await m.keys(h.nativeKeys, h.manager, []);
	assert.deepEqual(listed, ['alpha', longName, 'zeta']);

	// Fresh bucketMethods instance with same storageKey resolves long name from IDB
	const m2 = bucketMethods(h.ctx);
	const listedReloaded = await m2.keys(h.nativeKeys, h.manager, []);
	assert.deepEqual(listedReloaded, ['alpha', longName, 'zeta']);

	// Delete removes only the targeted site-a bucket
	await m.delete(h.nativeDelete, h.manager, ['alpha']);
	const afterDelete = await m.keys(h.nativeKeys, h.manager, []);
	assert.deepEqual(afterDelete, [longName, 'zeta']);
});

test('src/inject/storageBucketMethods.ts validates names and enforces opaque context security errors', async () => {
	const { bucketMethods } = await loadStorageBucketMethods();

	const h = makeHarness();
	const m = bucketMethods(h.ctx);
	await assert.rejects(
		() => m.open(h.nativeOpen, h.manager, ['BadName']),
		/not a valid name/,
	);
	await assert.rejects(
		() => m.open(h.nativeOpen, h.manager, ['-leading']),
		/not a valid name/,
	);
	await assert.rejects(
		() => m.open(h.nativeOpen, h.manager, ['a'.repeat(64)]),
		/not a valid name/,
	);
	await assert.rejects(
		() => m.delete(h.nativeDelete, h.manager, ['Invalid!']),
		/not a valid name/,
	);

	// Opaque origin refuses open, keys, and delete with SecurityError
	const hOpaque = makeHarness({ opaque: true });
	const mOpaque = bucketMethods(hOpaque.ctx);
	await assert.rejects(
		() => mOpaque.open(hOpaque.nativeOpen, hOpaque.manager, ['ok']),
		(err) => err.name === 'SecurityError',
	);
	await assert.rejects(
		() => mOpaque.keys(hOpaque.nativeKeys, hOpaque.manager, []),
		(err) => err.name === 'SecurityError',
	);
	await assert.rejects(
		() => mOpaque.delete(hOpaque.nativeDelete, hOpaque.manager, ['ok']),
		(err) => err.name === 'SecurityError',
	);
});
