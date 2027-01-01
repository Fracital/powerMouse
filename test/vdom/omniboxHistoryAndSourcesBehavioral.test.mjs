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

const { visitHistory } = await loadModule('src/omnibox/history.ts');
const { bookmarkRows, safeIcon, tabRows } = await loadModule(
	'src/omnibox/sources.ts',
);

function memoryStore() {
	const map = new Map();
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		size: () => map.size,
	};
}

describe('omnibox/history visitHistory', () => {
	test('records newest-first, coalesces same-tab updates, forgets by canonicalUrl, and clears', () => {
		const store = memoryStore();
		const hist = visitHistory({ store, key: 'test:visits', cap: 10 });

		hist.record('t1', { url: 'about:blank', title: 'Ignored' }, 100);
		assert.equal(hist.visits().length, 0);

		hist.record('t1', { url: 'https://example.com/' }, 1000);
		hist.record(
			't1',
			{
				url: 'https://example.com/',
				title: 'Example Home',
				icon: '/icons/ex.png',
			},
			1010,
		);
		assert.equal(hist.visits().length, 1);
		assert.equal(hist.visits()[0].title, 'Example Home');
		assert.equal(hist.visits()[0].icon, '/icons/ex.png');

		hist.record(
			't2',
			{ url: 'https://www.example.com/', title: 'WWW Example' },
			2000,
		);
		hist.record('t2', { url: 'https://other.org/', title: 'Other' }, 3000);
		assert.deepEqual(
			hist.visits().map((v) => v.url),
			[
				'https://other.org/',
				'https://www.example.com/',
				'https://example.com/',
			],
		);

		hist.forget('https://example.com/');
		assert.deepEqual(
			hist.visits().map((v) => v.url),
			['https://other.org/'],
		);

		hist.clear();
		assert.equal(hist.visits().length, 0);
		assert.equal(store.size(), 0);
	});
});

describe('omnibox/sources safeIcon, bookmarkRows, and tabRows', () => {
	test('safeIcon accepts data:image and same-origin paths only', () => {
		assert.equal(
			safeIcon('data:image/png;base64,AA=='),
			'data:image/png;base64,AA==',
		);
		assert.equal(safeIcon('/assets/icon.svg'), '/assets/icon.svg');
		assert.equal(safeIcon('//evil.com/x.png'), undefined);
		assert.equal(safeIcon('https://evil.com/x.png'), undefined);
		assert.equal(safeIcon('javascript:alert(1)'), undefined);
		assert.equal(safeIcon(null), undefined);
	});

	test('bookmarkRows filters non-http URLs and strips external icons', () => {
		const rows = bookmarkRows('ex', [
			{
				url: 'https://example.com/',
				title: 'Example',
				icon: 'https://evil.com/fav.ico',
			},
			{ url: 'javascript:void(0)', title: 'Bad' },
		]);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].kind, 'url');
		assert.equal(rows[0].icon, undefined);
		assert.equal(rows[0].title, 'Example');
	});

	test('tabRows scores matching tabs above zero and invokes activate()', () => {
		let activated = 0;
		const rows = tabRows('docs', [
			{
				id: 1,
				url: 'https://docs.example.com/',
				title: 'Docs',
				icon: '/fav.png',
				activate: () => {
					activated += 1;
				},
			},
			{
				id: 2,
				url: 'about:blank',
				title: 'Blank',
				activate: () => {},
			},
		]);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].kind, 'tab');
		assert.equal(rows[0].icon, '/fav.png');
		assert.ok(rows[0].score > 0);
		rows[0].run();
		assert.equal(activated, 1);
	});
});
