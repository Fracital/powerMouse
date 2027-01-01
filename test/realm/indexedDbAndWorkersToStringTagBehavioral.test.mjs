import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMod() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('mdnIndexedDbAndWorkers classes expose Symbol.toStringTag', async () => {
	const {
		VirtualIDBKeyRange,
		VirtualDOMStringList,
		VirtualIDBFactory,
		VirtualCacheStorage,
		VirtualLockManager,
		VirtualCookieStore,
		VirtualNavigation,
	} = await loadMod();

	const cases = [
		[VirtualIDBKeyRange.only(1), 'IDBKeyRange'],
		[new VirtualDOMStringList(['a']), 'DOMStringList'],
		[new VirtualIDBFactory(), 'IDBFactory'],
		[new VirtualCacheStorage(), 'CacheStorage'],
		[new VirtualLockManager(), 'LockManager'],
		[new VirtualCookieStore(), 'CookieStore'],
		[new VirtualNavigation(), 'Navigation'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
