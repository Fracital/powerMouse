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
					poolOrigins,
					SiteSlots,
					slotAllow,
				} from './src/controller/sitePool.ts';
				export { ClientFrames } from './src/controller/clientFrames.ts';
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

test('sitePool: poolOrigins validates schemes, deduplicates, and rejects host origin', async () => {
	const { poolOrigins } = await loadModules();

	assert.deepEqual(
		poolOrigins(
			{
				origins: [
					'https://s1.example/a',
					'https://s1.example/b',
					'http://s2.example:8080',
				],
			},
			'https://host.example',
		),
		['https://s1.example', 'http://s2.example:8080'],
	);
	assert.throws(
		() =>
			poolOrigins({ origins: ['ftp://s1.example'] }, 'https://host.example'),
		TypeError,
	);
	assert.throws(
		() =>
			poolOrigins(
				{ origins: ['https://host.example'] },
				'https://host.example',
			),
		TypeError,
	);
	assert.throws(
		() => poolOrigins({ origins: [] }, 'https://host.example'),
		TypeError,
	);
});

test('sitePool: SiteSlots assigns distinct slots, avoids from/dead, and persists last', async () => {
	const { SiteSlots } = await loadModules();
	const store = new Map();
	const storage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
	};
	const slots = new SiteSlots(
		['https://s1.example', 'https://s2.example'],
		storage,
		Promise.resolve(null),
	);

	assert.equal(await slots.known('a.example'), null);
	const sA = await slots.originOf('a.example');
	assert.equal(sA, 'https://s1.example');
	assert.equal(await slots.known('a.example'), 'https://s1.example');
	assert.equal(slots.usedHere('https://s1.example'), true);
	assert.equal(slots.last(), 'https://s1.example');

	const sB = await slots.originOf('b.example', sA);
	assert.equal(sB, 'https://s2.example');

	// dead slot excluded from last() and next()
	const dead = new Set(['https://s1.example', 'https://s2.example']);
	assert.equal(slots.last(dead), null);
	assert.equal(await slots.next(dead), null);
	await assert.rejects(() => slots.originOf('c.example', undefined, dead));
});

test('sitePool: slotAllow appends slots to self/src/own and unlisted features', async () => {
	const { slotAllow } = await loadModules();

	const result = slotAllow(
		"camera 'self'; payment *; usb https://other.example",
		['https://s1.example', 'https://s2.example'],
		'https://host.example',
		['camera', 'geolocation'],
	);
	assert.equal(
		result,
		"camera 'self' https://s1.example https://s2.example; payment *; usb https://other.example; geolocation 'self' https://s1.example https://s2.example",
	);
});

test('ClientFrames: attributes clients, resolves owner frame, drops disconnected, and prunes gone', async () => {
	const { ClientFrames } = await loadModules();
	const f1 = { element: { isConnected: true } };
	const f2 = { element: { isConnected: true } };
	const live = [f1, f2];
	const goneCalls = [];

	const cf = new ClientFrames(
		() => live,
		async (ids) => {
			goneCalls.push(ids);
			return ids.filter((id) => id === 'c1');
		},
	);

	cf.attribute('c1', f1);
	cf.attribute('c2', f2);
	assert.equal(cf.frame('c1'), f1);
	assert.equal(cf.frame('worker-1', 'c2'), f2);
	assert.deepEqual(cf.sizes, { clients: 2, silent: 0 });

	cf.silence('silent-1');
	assert.equal(cf.silent('silent-1'), true);
	assert.deepEqual(cf.sizes, { clients: 2, silent: 1 });

	// disconnecting frame drops its mapping on lookup
	f2.element.isConnected = false;
	assert.equal(cf.frame('c2'), null);

	// 16 additions trigger gone() sweep which removes c1
	for (let i = 0; i < 16; i++) cf.attribute(`n${i}`, f1);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(goneCalls.length >= 1);
	assert.equal(cf.frame('c1'), null);
});
