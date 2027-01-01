import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBucketMethods() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/storageBucketMethods.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}#${Math.random()}`);
}

function makeHarness({ key = 'https://a.example', opaque = false } = {}) {
	let currentKey = key;
	let isOpaque = opaque;
	const buckets = new Map();
	const dbsByBucket = new Map();
	const openCalls = [];
	const deleteCalls = [];
	const namedCalls = [];
	const manager = { tag: 'manager' };

	function getOrCreateBucket(real) {
		if (!buckets.has(real)) {
			const bucket = { _real: real };
			buckets.set(real, bucket);
			dbsByBucket.set(bucket, new Set());
		}
		return buckets.get(real);
	}

	const context = {
		storageKey: () => currentKey,
		opaque: () => isOpaque,
		isManager: (that) => that === manager,
		nativeOpen: async (real) => getOrCreateBucket(real),
		named: (bucket) => {
			namedCalls.push(bucket._real);
		},
		idbGet: function () {
			return this;
		},
		databasesOf: async function () {
			return [...(dbsByBucket.get(this) ?? [])].map((name) => ({ name }));
		},
		openDatabase: function (name) {
			const req = { result: { close() {} }, onsuccess: null, onerror: null };
			queueMicrotask(() => {
				dbsByBucket.get(this)?.add(name);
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

	const targetOpen = async function (name, options) {
		openCalls.push({ that: this, name, options });
		if (name === '') {
			throw new TypeError(`The bucket name '' is not a valid name.`);
		}
		return getOrCreateBucket(name);
	};

	const targetDelete = async function (name) {
		deleteCalls.push({ that: this, name });
	};

	const targetKeys = async function () {
		return [...buckets.keys()];
	};

	const targetName = function () {
		return this._real;
	};

	return {
		manager,
		context,
		buckets,
		dbsByBucket,
		openCalls,
		deleteCalls,
		namedCalls,
		targetOpen,
		targetDelete,
		targetKeys,
		targetName,
		setKey: (next) => {
			currentKey = next;
		},
		setOpaque: (next) => {
			isOpaque = next;
		},
	};
}

test('storageBucketMethods enforces opaque SecurityError, name validation, and passthrough', async () => {
	const { bucketMethods } = await loadBucketMethods();
	const h = makeHarness({ opaque: true });
	const methods = bucketMethods(h.context);

	await assert.rejects(
		() => methods.open(h.targetOpen, h.manager, ['cache']),
		(err) => err.name === 'SecurityError' && err.message.includes("'open'"),
	);
	await assert.rejects(
		() => methods.keys(h.targetKeys, h.manager, []),
		(err) => err.name === 'SecurityError' && err.message.includes("'keys'"),
	);
	await assert.rejects(
		() => methods.delete(h.targetDelete, h.manager, ['cache']),
		(err) => err.name === 'SecurityError' && err.message.includes("'delete'"),
	);

	// Passthrough for non-manager receiver, empty args, or symbol name.
	const foreign = { tag: 'not-manager' };
	await methods.open(h.targetOpen, foreign, ['raw']);
	await methods.open(h.targetOpen, h.manager, []);
	await methods.open(h.targetOpen, h.manager, [Symbol('s')]);
	assert.equal(h.openCalls.length, 3);
	assert.equal(h.openCalls[0].name, 'raw');

	h.setOpaque(false);
	for (const bad of ['', '-lead', '_lead', 'Upper', 'a'.repeat(64)]) {
		await assert.rejects(
			() => methods.open(h.targetOpen, h.manager, [bad]),
			(err) => err instanceof TypeError && err.message.includes('not a valid'),
		);
		await assert.rejects(
			() => methods.delete(h.targetDelete, h.manager, [bad]),
			(err) => err instanceof TypeError && err.message.includes('not a valid'),
		);
	}

	// Non-invalid-name option error from targetOpen is rethrown unchanged.
	const sentinel = new RangeError('bad persisted option');
	await assert.rejects(
		() =>
			methods.open(
				async () => {
					throw sentinel;
				},
				h.manager,
				['Bad!', { quota: -1 }],
			),
		(err) => err === sentinel,
	);
});

test('storageBucketMethods isolates sites and round-trips long names through IDB metadata', async () => {
	const { bucketMethods } = await loadBucketMethods();
	const h = makeHarness({ key: 'https://a.example' });
	const methods = bucketMethods(h.context);

	const shortB = await methods.open(h.targetOpen, h.manager, ['zeta']);
	const shortA = await methods.open(h.targetOpen, h.manager, ['alpha']);
	assert.equal(methods.name(h.targetName, shortA, []), 'alpha');
	assert.equal(methods.name(h.targetName, shortB, []), 'zeta');
	assert.match(shortA._real, /^[a-z0-9]{24}alpha$/);

	// 50-char name exceeds 63 - 24 = 39 chars, so it uses hashed storage + IDB record.
	const longName = 'bucket-' + 'x'.repeat(43);
	const longBucket = await methods.open(h.targetOpen, h.manager, [longName]);
	assert.match(longBucket._real, /^[a-z0-9]{24}_[a-z0-9]{24}$/);
	assert.equal(methods.name(h.targetName, longBucket, []), longName);
	assert.ok(h.dbsByBucket.get(longBucket).has(`#${longName}`));

	// Second site cannot see site A's buckets.
	h.setKey('https://b.example');
	const otherBucket = await methods.open(h.targetOpen, h.manager, ['only-b']);
	assert.deepEqual(await methods.keys(h.targetKeys, h.manager, []), ['only-b']);
	assert.notEqual(otherBucket._real.slice(0, 24), shortA._real.slice(0, 24));

	// Fresh bucketMethods instance with cold longNames map recovers long name via IDB.
	h.setKey('https://a.example');
	const coldMethods = bucketMethods(h.context);
	const listed = await coldMethods.keys(h.targetKeys, h.manager, []);
	assert.deepEqual(listed, ['alpha', longName, 'zeta']);
	assert.equal(coldMethods.name(h.targetName, longBucket, []), longName);

	await coldMethods.delete(h.targetDelete, h.manager, [longName]);
	assert.equal(h.deleteCalls.at(-1).name, longBucket._real);
});
