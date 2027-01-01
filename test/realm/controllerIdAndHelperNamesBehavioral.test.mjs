import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ID_PATTERN,
					controllerId,
					fingerprintSeed,
					keptHelperNames,
					forgetControllerIds,
				} from './src/controller/id.ts';
				export {
					syncFreezes,
					takeSyncFreezes,
				} from './src/controller/syncFreezes.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('id: controllerId, fingerprintSeed, keptHelperNames, and forgetControllerIds', async () => {
	const {
		ID_PATTERN,
		controllerId,
		fingerprintSeed,
		keptHelperNames,
		forgetControllerIds,
	} = await loadModules();

	assert.equal(controllerId('abc_123-XYZ'), 'abc_123-XYZ');
	assert.equal(ID_PATTERN.test('abc_123-XYZ'), true);
	assert.throws(() => controllerId(''), TypeError);
	assert.throws(() => controllerId('bad/id'), TypeError);
	assert.throws(() => controllerId('a'.repeat(33)), TypeError);

	const store = new Map();
	const prevStorage = globalThis.localStorage;
	globalThis.localStorage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
		removeItem: (k) => store.delete(k),
	};
	try {
		const s1 = fingerprintSeed();
		const s2 = fingerprintSeed();
		assert.equal(s1, s2);
		assert.ok(Number.isInteger(s1) && s1 >= 0 && s1 <= 0xffffffff);

		const n1 = keptHelperNames(['$taken']);
		const n2 = keptHelperNames();
		assert.deepEqual(n1, n2);
		assert.match(n1.access, /^\$[A-Za-z0-9_$]{4}$/);
		assert.match(n1.globalProxy, /^\$[A-Za-z0-9_$]{12}$/);
		assert.match(n1.globalName, /^\$[A-Za-z0-9_$]{12}$/);
		assert.notEqual(n1.globalProxy, n1.globalName);

		await forgetControllerIds();
		assert.equal(store.size, 0);
	} finally {
		if (prevStorage === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevStorage;
	}
});

test('syncFreezes: returns null in Node without Worker/indexedDB', async () => {
	const { syncFreezes, takeSyncFreezes } = await loadModules();
	assert.equal(await syncFreezes(), null);
	assert.equal(await takeSyncFreezes(), null);
});
