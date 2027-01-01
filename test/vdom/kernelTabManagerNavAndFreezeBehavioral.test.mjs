import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadTabManager() {
	const result = await esbuild.build({
		entryPoints: ['src/kernel/TabManager.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { TabManager, generateStompHomepageHtml } = await loadTabManager();

describe('src/kernel/TabManager homepage escaping, navigation, and freezing', () => {
	test('HTML-escapes title and bookmark URLs in generateStompHomepageHtml', () => {
		const html = generateStompHomepageHtml({
			title: '<script>alert(1)</script>',
			bookmarks: [{ label: 'A & B', url: 'https://example.com/?x="1"&y=2' }],
		});
		assert.equal(html.includes('<script>alert(1)</script>'), false);
		assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
		assert.equal(html.includes('A &amp; B'), true);
		assert.equal(
			html.includes('https://example.com/?x=&quot;1&quot;&amp;y=2'),
			true,
		);
	});

	test('navigates back/forward, freezes only inactive tabs, and disposes cleanly', async () => {
		const mgr = new TabManager();
		try {
			const t1 = await mgr.createTab({
				url: 'https://a.ex/',
				html: '<title>A</title>',
				loadPage: true,
			});
			await mgr.navigate(t1.id, 'https://b.ex/', {
				html: '<title>B</title>',
			});
			assert.equal(mgr.getTab(t1.id)?.url, 'https://b.ex/');

			assert.equal(await mgr.back(t1.id), true);
			assert.equal(mgr.getTab(t1.id)?.url, 'https://a.ex/');
			assert.equal(await mgr.forward(t1.id), true);
			assert.equal(mgr.getTab(t1.id)?.url, 'https://b.ex/');

			const t2 = await mgr.createTab({
				url: 'https://c.ex/',
				html: '<title>C</title>',
				active: true,
			});
			const frozen = mgr.freezeBackgroundTabs();
			assert.deepEqual(frozen, [t1.id]);
			assert.equal(mgr.getTab(t1.id)?.frozen, true);
			assert.equal(mgr.getTab(t2.id)?.frozen, false);
		} finally {
			mgr.dispose();
		}
		assert.equal(mgr.isDisposed, true);
	});
});
