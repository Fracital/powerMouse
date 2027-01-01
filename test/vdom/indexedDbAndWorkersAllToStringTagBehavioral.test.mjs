import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIndexedDbAndWorkers() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('all 31 mdnIndexedDbAndWorkers Virtual* classes expose exact WebIDL Symbol.toStringTag', async () => {
	const mod = await loadIndexedDbAndWorkers();
	const expected = [
		['VirtualEvent', 'Event'],
		['VirtualEventTarget', 'EventTarget'],
		['VirtualDOMStringList', 'DOMStringList'],
		['VirtualIDBKeyRange', 'IDBKeyRange'],
		['VirtualIDBVersionChangeEvent', 'IDBVersionChangeEvent'],
		['VirtualIDBRequest', 'IDBRequest'],
		['VirtualIDBOpenDBRequest', 'IDBOpenDBRequest'],
		['VirtualIDBCursor', 'IDBCursor'],
		['VirtualIDBCursorWithValue', 'IDBCursorWithValue'],
		['VirtualIDBIndex', 'IDBIndex'],
		['VirtualIDBObjectStore', 'IDBObjectStore'],
		['VirtualIDBTransaction', 'IDBTransaction'],
		['VirtualIDBDatabase', 'IDBDatabase'],
		['VirtualIDBFactory', 'IDBFactory'],
		['VirtualCache', 'Cache'],
		['VirtualCacheStorage', 'CacheStorage'],
		['VirtualCookieChangeEvent', 'CookieChangeEvent'],
		['VirtualCookieStore', 'CookieStore'],
		['VirtualPermissionStatus', 'PermissionStatus'],
		['VirtualPermissions', 'Permissions'],
		['VirtualLock', 'Lock'],
		['VirtualLockManager', 'LockManager'],
		['VirtualNavigationHistoryEntry', 'NavigationHistoryEntry'],
		[
			'VirtualNavigationCurrentEntryChangeEvent',
			'NavigationCurrentEntryChangeEvent',
		],
		['VirtualNavigateEvent', 'NavigateEvent'],
		['VirtualNavigation', 'Navigation'],
		['VirtualMessageEvent', 'MessageEvent'],
		['VirtualErrorEvent', 'ErrorEvent'],
		['VirtualMessagePort', 'MessagePort'],
		['VirtualWorker', 'Worker'],
		['VirtualSharedWorker', 'SharedWorker'],
	];
	for (const [clsName, tag] of expected) {
		const proto = mod[clsName].prototype;
		assert.equal(proto[Symbol.toStringTag], tag, clsName);
		assert.equal(
			Object.prototype.toString.call(Object.create(proto)),
			`[object ${tag}]`,
			clsName,
		);
	}
});
