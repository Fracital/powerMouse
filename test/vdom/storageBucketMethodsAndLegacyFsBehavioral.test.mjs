import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { bucketMethods } from './src/inject/storageBucketMethods.ts';
				export {
					partitionLegacyFileSystem,
					dropLegacyFileSystem,
				} from './src/inject/legacyFileSystem.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('storageBucketMethods prefixes names by storageKey, validates names, filters keys, and records long names', async () => {
	const { bucketMethods } = await loadModules();

	let storageKey = 'site-a';
	let opaque = false;
	const store = new Map();
	const idbRecords = new Map();

	const makeBucket = (realName) => ({
		_real: realName,
		get name() {
			return this._real;
		},
		indexedDB: {
			databases: async () =>
				idbRecords.has(realName) ? [{ name: idbRecords.get(realName) }] : [],
			open: (dbName) => {
				const req = { result: { close() {} }, onsuccess: null, onerror: null };
				idbRecords.set(realName, dbName);
				queueMicrotask(() => req.onsuccess?.());
				return req;
			},
		},
	});

	class FakeManager {}
	const mgr = new FakeManager();
	const ctx = {
		storageKey: () => storageKey,
		opaque: () => opaque,
		isManager: (that) => that === mgr,
		nativeOpen: async function (real) {
			if (!real) throw new TypeError("The bucket name '' is not a valid name.");
			let b = store.get(real);
			if (!b) {
				b = makeBucket(real);
				store.set(real, b);
			}
			return b;
		},
		databasesOf: function () {
			return this.databases();
		},
		openDatabase: function (dbName) {
			return this.open(dbName);
		},
		named() {
			if (!ctx.idbGet) {
				ctx.idbGet = function () {
					return this.indexedDB;
				};
			}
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

	const methods = bucketMethods(ctx);

	// Invalid bucket name rejected
	await assert.rejects(
		() => methods.open(ctx.nativeOpen, mgr, ['BadName']),
		/not a valid name/,
	);
	await assert.rejects(
		() => methods.delete(async () => {}, mgr, ['BadName']),
		/not a valid name/,
	);

	// Short name open & delete scoped to site-a
	const b1 = await methods.open(ctx.nativeOpen, mgr, ['cache-1']);
	assert.equal(b1._real.length, 24 + 'cache-1'.length);
	assert.equal(
		methods.name(
			function () {
				return this._real;
			},
			b1,
			[],
		),
		'cache-1',
	);

	// Long name (> 63 - 24 = 39 chars) uses hashed name and records #name in IDB
	const longName = 'a'.repeat(50);
	const bLong = await methods.open(ctx.nativeOpen, mgr, [longName]);
	assert.equal(bLong._real[24], '_');
	assert.equal(
		methods.name(
			function () {
				return this._real;
			},
			bLong,
			[],
		),
		longName,
	);
	assert.equal(idbRecords.get(bLong._real), `#${longName}`);

	// Another site's bucket is hidden from site-a's keys()
	storageKey = 'site-b';
	await methods.open(ctx.nativeOpen, mgr, ['secret']);

	storageKey = 'site-a';
	const listed = await methods.keys(async () => [...store.keys()], mgr, []);
	assert.deepEqual(listed, [longName, 'cache-1'].sort());

	// Deleting removes the prefixed bucket
	let deletedReal = '';
	await methods.delete(
		async (real) => {
			deletedReal = real;
			store.delete(real);
		},
		mgr,
		['cache-1'],
	);
	assert.equal(deletedReal, b1._real);

	// Opaque context throws SecurityError
	opaque = true;
	await assert.rejects(
		() => methods.open(ctx.nativeOpen, mgr, ['x']),
		(err) => err.name === 'SecurityError',
	);
	await assert.rejects(
		() => methods.keys(async () => [], mgr, []),
		(err) => err.name === 'SecurityError',
	);
});

test('legacyFileSystem confines paths to site root, rewrites toURL, handles opaque refusals, and drops directories', async () => {
	const { partitionLegacyFileSystem, dropLegacyFileSystem } =
		await loadModules();

	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};

	const requestedPaths = [];
	const removedRoots = [];

	class FakeEntry {
		constructor(fs, fullPath) {
			this._fs = fs;
			this._fullPath = fullPath;
		}
		get filesystem() {
			return this._fs;
		}
		get fullPath() {
			return this._fullPath;
		}
		get name() {
			if (this._fullPath === '/') return '';
			return this._fullPath.slice(this._fullPath.lastIndexOf('/') + 1);
		}
		toURL() {
			return `filesystem:https://proxy.test/temporary${this._fullPath}`;
		}
		getParent(ok) {
			ok?.(new FakeEntry(this._fs, '/parent'));
		}
		moveTo() {}
		copyTo() {}
		remove() {}
	}
	class FakeDirectoryEntry extends FakeEntry {
		getFile(path, opts, ok) {
			requestedPaths.push(['file', path]);
			ok?.(new FakeFileEntry(this._fs, path));
		}
		getDirectory(path, opts, ok) {
			requestedPaths.push(['dir', path]);
			ok?.(new FakeDirectoryEntry(this._fs, path));
		}
		removeRecursively(ok) {
			removedRoots.push(this._fullPath);
			ok?.();
		}
	}
	class FakeFileEntry extends FakeEntry {}
	class FakeFS {
		constructor(name) {
			this._name = name;
			this._root = new FakeDirectoryEntry(this, '/');
		}
		get name() {
			return this._name;
		}
		get root() {
			return this._root;
		}
	}

	const client = {
		storageKey: 'https://example.test',
		profile: '',
		opaqueRequests: false,
		url: { url: new URL('https://example.test/page') },
		global: { location: { href: 'https://proxy.test/s/p/' } },
		realOrigin: () => 'https://proxy.test',
	};

	const resolveCalls = [];
	const nativeResolve = (url, ok, err) => {
		resolveCalls.push(url);
		if (url.includes('unsafe.invalid')) {
			err?.(new Error('refused'));
			return;
		}
		ok?.(
			new FakeDirectoryEntry(new FakeFS('https_proxy.test_0:Temporary'), '/'),
		);
	};

	const hooks = partitionLegacyFileSystem(client, proxyModule, nativeResolve);
	const fs = new FakeFS('https_proxy.test_0:Temporary');

	let gotFS = null;
	hooks.webkitRequestFileSystem((_type, _size, ok) => ok(fs), {}, [
		0,
		1024,
		(s) => (gotFS = s),
	]);
	assert.equal(gotFS, fs);
	assert.equal(fs.name, 'https_example.test_0:Temporary');

	// Site root presents as '/' with empty name and parent equal to root
	const root = fs.root;
	assert.equal(root.fullPath, '/');
	assert.equal(root.name, '');
	assert.equal(root.toURL(), 'filesystem:https://example.test/temporary/');

	// Traversal past site root is clamped to site root
	let gotFile = null;
	root.getFile('../../etc/passwd', {}, (e) => (gotFile = e));
	const sitePrefix = root._fullPath;
	assert.equal(gotFile._fullPath, `${sitePrefix}/etc/passwd`);
	assert.equal(gotFile.fullPath, '/etc/passwd');
	assert.equal(
		gotFile.toURL(),
		'filesystem:https://example.test/temporary/etc/passwd',
	);

	// getParent on site root returns root itself
	let parent = null;
	root.getParent((p) => (parent = p));
	assert.equal(parent._fullPath, sitePrefix);

	// Opaque origin refuses via UNSAFE_URL
	client.opaqueRequests = true;
	let opaqueErr = null;
	hooks.webkitRequestFileSystem(
		() => assert.fail('native request should not run'),
		{},
		[0, 0, () => {}, (e) => (opaqueErr = e)],
	);
	assert.ok(opaqueErr);
	assert.equal(resolveCalls[0], 'filesystem:http://unsafe.invalid/temporary/');

	// dropLegacyFileSystem removes site directory from TEMPORARY and PERSISTENT
	let dropped = false;
	dropLegacyFileSystem(
		{},
		(_type, _size, ok) =>
			ok(new FakeFS(_type === 0 ? 'a:Temporary' : 'a:Persistent')),
		'https://example.test',
		'',
		() => {
			dropped = true;
		},
	);
	assert.equal(dropped, true);
	assert.deepEqual(removedRoots, [sitePrefix, sitePrefix]);
});
