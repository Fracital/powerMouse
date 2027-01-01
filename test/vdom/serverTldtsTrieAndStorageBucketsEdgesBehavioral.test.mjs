import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs, plugins = []) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/tldtsTrie.ts decodes swPart JSON into expected typed arrays', async () => {
	const sampleTrie = {
		nodeFlags: [0, 1, 255],
		edgeStart: [0, 3, 65535],
		edgeLength: [1, 2, 3],
		edgeChild: [2, 1, 0],
		labelText: 'comorgnet',
		rulesRoot: 1,
		exceptionsRoot: 2,
	};
	const stubPlugin = {
		name: 'sw-parts-stub',
		setup(build) {
			build.onResolve({ filter: /^\.\/swParts$/ }, () => ({
				path: 'sw-parts-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: `export function swPart(name) {
					if (name !== 'tldts-trie') throw new Error('unexpected part: ' + name);
					return ${JSON.stringify(JSON.stringify(sampleTrie))};
				}`,
				loader: 'js',
			}));
		},
	};
	const mod = await bundleAndImport(
		path.join(ROOT, 'src/server/tldtsTrie.ts'),
		[stubPlugin],
	);
	assert.ok(mod.nodeFlags instanceof Uint8Array);
	assert.deepEqual([...mod.nodeFlags], sampleTrie.nodeFlags);
	assert.ok(mod.edgeStart instanceof Uint16Array);
	assert.deepEqual([...mod.edgeStart], sampleTrie.edgeStart);
	assert.ok(mod.edgeLength instanceof Uint8Array);
	assert.deepEqual([...mod.edgeLength], sampleTrie.edgeLength);
	assert.ok(mod.edgeChild instanceof Uint16Array);
	assert.deepEqual([...mod.edgeChild], sampleTrie.edgeChild);
	assert.equal(mod.labelText, 'comorgnet');
	assert.equal(mod.rulesRoot, 1);
	assert.equal(mod.exceptionsRoot, 2);
});

test('src/inject/storageBucketMethods.ts isolates per-site prefixes, long names, keys, delete, and errors', async () => {
	const { bucketMethods } = await bundleAndImport(
		path.join(ROOT, 'src/inject/storageBucketMethods.ts'),
	);

	let currentKey = 'https://alpha.example';
	let isOpaque = false;
	const manager = {};
	const buckets = new Map();
	const dbs = new Map();

	const makeBucket = (realName) => ({
		realName,
		idb: {
			databases: async () =>
				(dbs.get(realName) ?? []).map((name) => ({ name })),
			open: (dbName) => {
				const list = dbs.get(realName) ?? [];
				if (!list.includes(dbName)) list.push(dbName);
				dbs.set(realName, list);
				const req = {
					result: { close() {} },
					onsuccess: null,
					onerror: null,
				};
				queueMicrotask(() => req.onsuccess?.());
				return req;
			},
		},
	});

	const nativeOpen = async (name) => {
		if (name === '') {
			throw new TypeError("The bucket name '' is not a valid name.");
		}
		if (!buckets.has(name)) buckets.set(name, makeBucket(name));
		return buckets.get(name);
	};
	const nativeDelete = async (name) => {
		buckets.delete(name);
		dbs.delete(name);
	};
	const nativeKeys = async () => [...buckets.keys()];
	const nativeName = function () {
		return this.realName;
	};

	const context = {
		storageKey: () => currentKey,
		opaque: () => isOpaque,
		isManager: (that) => that === manager,
		nativeOpen,
		named: () => {},
		idbGet: function () {
			return this.idb;
		},
		databasesOf: function () {
			return this.databases();
		},
		openDatabase: function (name) {
			return this.open(name);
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

	const methods = bucketMethods(context);

	// Short name open + name() round-trip
	const alphaShort = await methods.open(nativeOpen, manager, ['cache']);
	assert.match(alphaShort.realName, /^[a-z0-9]{24}cache$/);
	assert.equal(methods.name(nativeName, alphaShort, []), 'cache');

	// Long name (> 39 chars, so 24 + len > 63) hashes with '_' and records '#<name>'
	const longName = 'bucket_' + 'x'.repeat(40);
	const alphaLong = await methods.open(nativeOpen, manager, [longName]);
	assert.match(alphaLong.realName, /^[a-z0-9]{24}_[a-z0-9]{24}$/);
	assert.equal(methods.name(nativeName, alphaLong, []), longName);
	assert.deepEqual(dbs.get(alphaLong.realName), [`#${longName}`]);

	// Second site cannot see alpha's buckets
	currentKey = 'https://beta.example';
	const betaShort = await methods.open(nativeOpen, manager, ['prefs']);
	assert.notEqual(
		betaShort.realName.slice(0, 24),
		alphaShort.realName.slice(0, 24),
	);
	assert.deepEqual(await methods.keys(nativeKeys, manager, []), ['prefs']);

	// Back to alpha: keys() returns sorted logical names including long name
	currentKey = 'https://alpha.example';
	assert.deepEqual(
		await methods.keys(nativeKeys, manager, []),
		[longName, 'cache'].sort(),
	);

	// Delete removes bucket for alpha only
	await methods.delete(nativeDelete, manager, ['cache']);
	assert.deepEqual(await methods.keys(nativeKeys, manager, []), [longName]);

	// Invalid names reject with TypeError
	for (const bad of ['', '-bad', 'Upper', 'has space', 'a'.repeat(64)]) {
		await assert.rejects(
			() => methods.open(nativeOpen, manager, [bad]),
			TypeError,
		);
	}
	await assert.rejects(
		() => methods.delete(nativeDelete, manager, ['-bad']),
		TypeError,
	);

	// Opaque context rejects with SecurityError on open, keys, delete
	isOpaque = true;
	for (const run of [
		() => methods.open(nativeOpen, manager, ['ok']),
		() => methods.keys(nativeKeys, manager, []),
		() => methods.delete(nativeDelete, manager, ['ok']),
	]) {
		await assert.rejects(run, (err) => {
			assert.equal(err.name, 'SecurityError');
			return true;
		});
	}
});
