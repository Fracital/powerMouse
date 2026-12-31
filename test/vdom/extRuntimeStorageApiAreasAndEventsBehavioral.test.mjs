import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { storageApi } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('storageApi exposes area quotas, clones set/change payloads, returns void on writes, and fans out onChanged', async () => {
	const { storageApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const workerCalls = [];
	const onMap = new Map();
	const dispatched = [];
	const ctx = {
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({
			api: { name },
			dispatch: (args) => dispatched.push([name, args]),
		}),
		on: (type, fn) => onMap.set(type, fn),
		worker: async (...args) => {
			workerCalls.push(args);
			return { k: 1 };
		},
	};

	const storage = storageApi(ctx);
	assert.equal(storage.local.QUOTA_BYTES, 10_485_760);
	assert.equal(storage.sync.QUOTA_BYTES, 102_400);
	assert.equal(storage.sync.QUOTA_BYTES_PER_ITEM, 8192);
	assert.equal(storage.sync.MAX_ITEMS, 512);
	assert.equal(storage.sync.MAX_WRITE_OPERATIONS_PER_HOUR, 1800);
	assert.equal(storage.sync.MAX_WRITE_OPERATIONS_PER_MINUTE, 120);
	assert.equal(storage.session.QUOTA_BYTES, 10_485_760);
	assert.equal(storage.AccessLevel.TRUSTED_CONTEXTS, 'TRUSTED_CONTEXTS');
	assert.equal(
		storage.AccessLevel.TRUSTED_AND_UNTRUSTED_CONTEXTS,
		'TRUSTED_AND_UNTRUSTED_CONTEXTS',
	);

	// Reads omit undefined keys as null.
	assert.deepEqual(await storage.local.get(), { k: 1 });
	await storage.sync.getKeys();
	await storage.session.getBytesInUse();
	assert.deepEqual(workerCalls.slice(0, 3), [
		['storage', 'get', 'local', null],
		['storage', 'getKeys', 'sync'],
		['storage', 'getBytesInUse', 'session', null],
	]);

	// Writes clone payload and return undefined.
	const items = { nested: [1] };
	assert.equal(await storage.local.set(items), undefined);
	items.nested.push(2);
	assert.deepEqual(workerCalls[3], [
		'storage',
		'set',
		'local',
		{ nested: [1] },
	]);
	assert.equal(await storage.local.remove('a'), undefined);
	assert.equal(await storage.local.clear(), undefined);
	assert.equal(
		await storage.session.setAccessLevel({
			accessLevel: 'TRUSTED_CONTEXTS',
		}),
		undefined,
	);

	// storage bus message dispatches independent copies to global and area onChanged.
	const changes = { k: { newValue: [1] } };
	onMap.get('storage')({ area: 'sync', changes });
	changes.k.newValue.push(9);
	assert.deepEqual(dispatched, [
		['storage.onChanged', [{ k: { newValue: [1] } }, 'sync']],
		['storage.sync.onChanged', [{ k: { newValue: [1] } }]],
	]);
});
