import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function makeMemoryStorage() {
	const map = new Map();
	return {
		map,
		getItem(k) {
			return map.has(k) ? map.get(k) : null;
		},
		setItem(k, v) {
			map.set(k, String(v));
		},
		removeItem(k) {
			map.delete(k);
		},
	};
}

function withPatchedGlobals(patches, fn) {
	const saved = new Map();
	for (const [key, value] of Object.entries(patches)) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			value,
			configurable: true,
			writable: true,
		});
	}
	const restore = () => {
		for (const [key, desc] of saved.entries()) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete globalThis[key];
		}
	};
	try {
		const res = fn();
		if (res && typeof res.then === 'function') {
			return res.finally(restore);
		}
		restore();
		return res;
	} catch (err) {
		restore();
		throw err;
	}
}

test('controller/id: validates ids, persists seed and helper names, claims and forgets ids', async () => {
	const mod = await bundleAndImport('src/controller/id.ts');
	assert.equal(mod.ID_PATTERN.test('tab_01-AZ'), true);
	assert.equal(mod.controllerId('tab_01-AZ'), 'tab_01-AZ');
	assert.throws(() => mod.controllerId(''), TypeError);
	assert.throws(() => mod.controllerId('a'.repeat(33)), TypeError);
	assert.throws(() => mod.controllerId('bad/id'), TypeError);
	assert.throws(() => mod.controllerId('bad id'), TypeError);
	assert.throws(() => mod.controllerId(123), TypeError);

	const ls = makeMemoryStorage();
	const ss = makeMemoryStorage();
	const heldLocks = new Set();
	const locks = {
		async request(name, options, cb) {
			if (options?.ifAvailable && heldLocks.has(name)) return cb(null);
			heldLocks.add(name);
			try {
				return await cb({ name });
			} finally {
				heldLocks.delete(name);
			}
		},
	};
	const fakeNavigator = { locks };

	await withPatchedGlobals(
		{ localStorage: ls, sessionStorage: ss, navigator: fakeNavigator },
		async () => {
			const seed1 = mod.fingerprintSeed();
			assert.equal(Number.isInteger(seed1), true);
			assert.ok(seed1 >= 0 && seed1 <= 0xffffffff);
			assert.equal(mod.fingerprintSeed(), seed1);

			const names1 = mod.keptHelperNames(['$taken']);
			assert.match(names1.access, /^\$[A-Za-z0-9_$]{4}$/);
			assert.match(names1.globalProxy, /^\$[A-Za-z0-9_$]{12}$/);
			assert.match(names1.globalName, /^\$[A-Za-z0-9_$]{12}$/);
			assert.notEqual(names1.access, names1.globalProxy);
			assert.notEqual(names1.access, names1.globalName);
			assert.notEqual(names1.globalProxy, names1.globalName);
			const names2 = mod.keptHelperNames();
			assert.deepEqual(names2, names1);

			// Invalid stored helper names are replaced cleanly.
			ls.setItem('kept-names', JSON.stringify({ access: 'bad' }));
			const names3 = mod.keptHelperNames();
			assert.match(names3.access, /^\$[A-Za-z0-9_$]{4}$/);

			const id1 = await mod.keptControllerId();
			assert.equal(mod.ID_PATTERN.test(id1), true);
			assert.equal(ls.getItem('kept-tab-ids'), JSON.stringify([id1]));
			mod.releaseControllerId(id1);

			await mod.forgetControllerIds();
			assert.equal(ls.getItem('kept-tab-ids'), null);
			assert.equal(ls.getItem('anti-fp-seed'), null);
			assert.equal(ls.getItem('kept-names'), null);
			assert.equal(ss.getItem('kept-tab-ids'), null);
		},
	);
});

test('controller/syncFreezes: fast-paths Chrome/Firefox UA and handles missing Worker/indexedDB', async () => {
	const mod = await bundleAndImport('src/controller/syncFreezes.ts');

	await withPatchedGlobals(
		{
			navigator: { userAgent: 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36' },
		},
		async () => {
			assert.equal(await mod.syncFreezes(), false);
			mod.measureSyncFreezesEarly();
			assert.equal(await mod.takeSyncFreezes(), false);
		},
	);

	await withPatchedGlobals(
		{
			navigator: { userAgent: 'Mozilla/5.0 Firefox/140.0' },
		},
		async () => {
			assert.equal(await mod.syncFreezes(), false);
		},
	);

	await withPatchedGlobals(
		{
			navigator: {
				userAgent: 'Mozilla/5.0 Version/18.0 Safari/605.1.15',
			},
			Worker: undefined,
			indexedDB: undefined,
		},
		async () => {
			assert.equal(await mod.syncFreezes(), null);
		},
	);
});

test('seenImageNatives: returns null without IntersectionObserver and 11 natives when present', async () => {
	await withPatchedGlobals({ IntersectionObserver: undefined }, async () => {
		const mod = await bundleAndImport('src/inject/dom/seenImageNatives.ts');
		assert.equal(mod.seenImageNatives, null);
	});

	const raf = () => 1;
	class FakeIO {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	class FakeDocument {
		get images() {
			return [];
		}
	}
	class FakeHTMLCollection {
		get length() {
			return 0;
		}
	}
	class FakeHTMLImageElement {
		get complete() {
			return true;
		}
		get src() {
			return '';
		}
	}
	class FakeIOEntry {
		get target() {
			return null;
		}
		get isIntersecting() {
			return true;
		}
	}

	await withPatchedGlobals(
		{
			requestAnimationFrame: raf,
			IntersectionObserver: FakeIO,
			Document: FakeDocument,
			HTMLCollection: FakeHTMLCollection,
			HTMLImageElement: FakeHTMLImageElement,
			IntersectionObserverEntry: FakeIOEntry,
		},
		async () => {
			const mod = await bundleAndImport('src/inject/dom/seenImageNatives.ts');
			assert.ok(Array.isArray(mod.seenImageNatives));
			assert.equal(mod.seenImageNatives.length, 11);
			assert.equal(mod.seenImageNatives[0], raf);
			assert.equal(mod.seenImageNatives[1], FakeIO);
			assert.equal(mod.seenImageNatives[2], FakeIO.prototype.observe);
			assert.equal(mod.seenImageNatives[3], FakeIO.prototype.unobserve);
			assert.equal(mod.seenImageNatives[4], FakeIO.prototype.disconnect);
			for (const entry of mod.seenImageNatives) {
				assert.equal(typeof entry, 'function');
			}
		},
	);
});
