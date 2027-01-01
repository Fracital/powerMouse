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

test('VirtualDOMStringList sorts items, guards bounds, coerces contains, and iterates', async () => {
	const { VirtualDOMStringList } = await loadMod();

	const list = new VirtualDOMStringList(['zebra', 'apple', '123']);
	assert.equal(list.length, 3);
	assert.deepEqual(Array.from(list), ['123', 'apple', 'zebra']);
	assert.equal(list.item(-1), null);
	assert.equal(list.item(3), null);
	assert.equal(list.item(1), 'apple');
	assert.equal(list.contains(123), true);
	assert.equal(list.contains('missing'), false);
});

test('VirtualCacheStorage isolates origins, tracks keys, and honors cacheName option in match', async () => {
	const { VirtualCacheStorage, CacheOriginRegistry } = await loadMod();

	const registry = new CacheOriginRegistry();
	const a = new VirtualCacheStorage('https://a.test', { registry });
	const b = new VirtualCacheStorage('https://b.test', { registry });

	const c1 = await a.open('v1');
	const c2 = await a.open('v2');
	await c1.put('https://a.test/data', new Response('from-v1'));
	await c2.put('https://a.test/data', new Response('from-v2'));

	assert.equal(await a.has('v1'), true);
	assert.equal(await b.has('v1'), false);
	assert.deepEqual(await a.keys(), ['v1', 'v2']);

	assert.equal(
		await a.match('https://a.test/data', { cacheName: 'missing' }),
		undefined,
	);
	const hitV2 = await a.match('https://a.test/data', { cacheName: 'v2' });
	assert.equal(await hitV2.text(), 'from-v2');

	const hitAny = await a.match('https://a.test/data');
	assert.equal(await hitAny.text(), 'from-v1');

	assert.equal(await a.delete('v1'), true);
	assert.equal(await a.delete('v1'), false);
	assert.deepEqual(await a.keys(), ['v2']);
});

test('VirtualCookieStore supports set/get/getAll/delete and emits change events', async () => {
	const { VirtualCookieStore } = await loadMod();

	const store = new VirtualCookieStore('https://example.test/app');
	const events = [];
	store.onchange = (ev) =>
		events.push({
			changed: ev.changed.map((c) => c.name),
			deleted: ev.deleted.map((c) => c.name),
		});

	await store.set('session', 'abc');
	assert.equal((await store.get('session')).value, 'abc');
	assert.equal((await store.getAll()).length, 1);

	await store.delete('session');
	assert.equal(await store.get('session'), null);
	assert.deepEqual(events, [
		{ changed: ['session'], deleted: [] },
		{ changed: [], deleted: ['session'] },
	]);
});

test('VirtualNavigation navigates, tracks entries, and traverses back/forward', async () => {
	const { VirtualNavigation } = await loadMod();

	const nav = new VirtualNavigation('https://example.test/one');
	assert.equal(nav.entries().length, 1);
	assert.equal(nav.currentEntry.url, 'https://example.test/one');

	await nav.navigate('https://example.test/two').committed;
	assert.equal(nav.entries().length, 2);
	assert.equal(nav.currentEntry.url, 'https://example.test/two');
	assert.equal(nav.canGoBack, true);
	assert.equal(nav.canGoForward, false);

	await nav.back().committed;
	assert.equal(nav.currentEntry.url, 'https://example.test/one');
	assert.equal(nav.canGoBack, false);
	assert.equal(nav.canGoForward, true);

	await nav.forward().committed;
	assert.equal(nav.currentEntry.url, 'https://example.test/two');
});
