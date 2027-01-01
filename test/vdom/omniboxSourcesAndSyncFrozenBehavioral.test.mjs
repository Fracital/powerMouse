import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { safeIcon, bookmarkRows, tabRows, historyRows, historyPicks } =
	await loadModule('src/omnibox/sources.ts');

describe('src/omnibox/sources', () => {
	test('safeIcon allows local paths and data:image/ URLs while blocking external/unsafe URLs', () => {
		assert.equal(safeIcon('/icons/app.png'), '/icons/app.png');
		assert.equal(
			safeIcon('data:image/png;base64,AAAA'),
			'data:image/png;base64,AAAA',
		);
		assert.equal(safeIcon('https://evil.example/icon.png'), undefined);
		assert.equal(safeIcon('http://evil.example/icon.png'), undefined);
		assert.equal(safeIcon('//evil.example/icon.png'), undefined);
		assert.equal(safeIcon('javascript:alert(1)'), undefined);
		assert.equal(safeIcon('/icons/bad path.png'), undefined);
		assert.equal(safeIcon('/icons/a.png?v=1'), undefined);
		assert.equal(safeIcon(null), undefined);
	});

	test('bookmarkRows, tabRows, historyRows, and historyPicks filter, score, and wire callbacks', () => {
		const bookmarks = bookmarkRows('docs', [
			{
				url: 'https://docs.example/guide',
				title: 'Docs Guide',
				icon: 'https://docs.example/favicon.ico',
			},
			{ url: 'javascript:void(0)', title: 'Ignored' },
		]);
		assert.equal(bookmarks.length, 1);
		assert.equal(bookmarks[0].icon, undefined);
		assert.equal(bookmarks[0].kind, 'url');

		let activated = 0;
		const tabs = tabRows('mail', [
			{
				id: 7,
				url: 'https://mail.example/inbox',
				title: 'Mail Inbox',
				icon: '/icons/mail.svg',
				activate: () => {
					activated++;
				},
			},
			{ id: 8, url: 'about:blank', title: 'Blank', activate: () => {} },
		]);
		assert.equal(tabs.length, 1);
		assert.equal(tabs[0].kind, 'tab');
		assert.equal(tabs[0].icon, '/icons/mail.svg');
		assert.ok(tabs[0].score > 1);
		tabs[0].run();
		assert.equal(activated, 1);

		const forgotten = [];
		const visits = [
			{ url: 'https://a.example/', title: 'A', at: 1000 },
			{ url: 'https://b.example/', title: 'B', at: 2000 },
			{ url: 'https://c.example/', title: 'C', at: 3000 },
		];
		const hRows = historyRows('', visits, (url) => forgotten.push(url));
		assert.equal(hRows.length, 3);
		hRows[0].forget();
		assert.equal(forgotten.length, 1);

		const picks = historyPicks(visits, ['https://c.example/']);
		assert.deepEqual(
			picks.recentSites.map((site) => site.url),
			['https://b.example/', 'https://a.example/'],
		);
		assert.equal(picks.topSites.length, 2);
	});
});

describe('src/server/syncFrozen', () => {
	test('handles unknown state, throwing asker, remembers boolean, and builds partitioned syncSeed', async () => {
		const mod = await loadModule('src/server/syncFrozen.ts');
		assert.equal(mod.syncFrozen(), undefined);

		const seedBefore = await mod.syncSeed(
			new URL('https://b.test/page'),
			'https://a.test',
			false,
			{ get: async () => [] },
			undefined,
		);
		assert.equal(seedBefore, undefined);

		const kept = [];
		mod.knowSyncFrozen(
			undefined,
			async () => {
				throw new Error('probe failed');
			},
			(value) => kept.push(value),
		);
		await mod.learnSyncFrozen();
		assert.equal(mod.syncFrozen(), undefined);
		assert.deepEqual(kept, []);

		mod.knowSyncFrozen(
			undefined,
			async () => true,
			(value) => kept.push(value),
		);
		await mod.learnSyncFrozen();
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(mod.syncFrozen(), true);
		assert.deepEqual(kept, [true]);

		const seed = await mod.syncSeed(
			new URL('https://b.test/page'),
			'https://a.test',
			false,
			{
				get: async (_url, opts) => {
					assert.deepEqual(opts, {
						partitionKey: 'https://a.test',
						site: 'cross-site',
					});
					return [{ name: 'sid', value: '1', httpOnly: true }];
				},
			},
			{
				localStorage: {
					getAll: async () => {
						throw new Error('storage unavailable');
					},
				},
				sessionStorage: {
					getAll: async () => ({ k: 'v' }),
				},
			},
		);
		assert.equal(seed.key, 'https://b.test^https://a.test');
		assert.deepEqual(seed.cookies, [
			{ name: 'sid', value: '1', httpOnly: true },
		]);
		assert.equal(seed.local, undefined);
		assert.deepEqual(seed.session, { k: 'v' });
	});
});
