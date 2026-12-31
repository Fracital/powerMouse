import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadTabManager() {
	const outDir = join(
		tmpdir(),
		`stomp-kernel-tabs-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'TabManager.mjs');
	await esbuild.build({
		entryPoints: ['src/kernel/TabManager.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('kernel TabManager and homepage HTML generation behavioral', async () => {
	const { mod, cleanup } = await loadTabManager();
	try {
		// generateStompHomepageHtml escapes HTML and renders options
		const html = mod.generateStompHomepageHtml({
			title: 'My <Browser> & "Tab"',
			version: '9.9.9',
			mode: 'desktop',
			aotEnabled: false,
			jitEnabled: false,
			bookmarks: [{ label: "Docs's", url: 'https://docs.test/?a=1&b=2' }],
		});
		assert.match(html, /My &lt;Browser&gt; &amp; &quot;Tab&quot;/);
		assert.match(html, /v9\.9\.9 \| mode: desktop \| AOT: off \| JIT: off/);
		assert.match(
			html,
			/href="https:\/\/docs\.test\/\?a=1&amp;b=2">Docs&#39;s<\/a>/,
		);

		// TabManager lifecycle
		const events = [];
		const tm = new mod.TabManager({
			onChange: (ev) => events.push(ev),
		});

		const t1 = await tm.createTab({
			url: 'https://one.test/',
			html: '<title>One</title>',
		});
		assert.equal(t1.state, 'active');
		assert.equal(t1.title, 'One');
		assert.equal(t1.canGoBack, false);
		assert.equal(t1.canGoForward, false);

		const t2 = await tm.createTab({
			url: 'https://two.test/',
			html: '<title>Two</title>',
			active: false,
		});
		assert.equal(t2.state, 'background');
		assert.equal(tm.getActiveTab()?.id, t1.id);
		assert.equal(tm.count, 2);

		// Freeze background tab with minIdleMs check
		assert.deepEqual(
			tm.freezeBackgroundTabs({ minIdleMs: 60_000, now: t2.lastActiveAt + 10 }),
			[],
		);
		assert.deepEqual(
			tm.freezeBackgroundTabs({ minIdleMs: 1000, now: t2.lastActiveAt + 5000 }),
			[t2.id],
		);
		assert.equal(tm.getTab(t2.id)?.frozen, true);
		assert.equal(tm.getTab(t2.id)?.state, 'frozen');

		// Switching to frozen tab unfreezes it
		const switched = tm.switchTab(t2.id);
		assert.equal(switched.frozen, false);
		assert.equal(switched.state, 'active');
		assert.equal(tm.getTab(t1.id)?.state, 'background');
		assert.ok(events.some((e) => e.type === 'unfreeze' && e.tabId === t2.id));

		// Navigate, back, forward, reload
		await tm.navigate(t2.id, 'https://three.test/', {
			html: '<title>Three</title>',
		});
		assert.equal(tm.getTab(t2.id)?.canGoBack, true);
		assert.equal(await tm.back(t2.id), true);
		assert.equal(tm.getTab(t2.id)?.url, 'https://two.test/');
		assert.equal(tm.getTab(t2.id)?.canGoForward, true);
		assert.equal(await tm.forward(t2.id), true);
		assert.equal(tm.getTab(t2.id)?.url, 'https://three.test/');
		assert.equal(await tm.forward(t2.id), false);

		// Close active tab promotes remaining tab
		assert.equal(tm.closeTab(t2.id), true);
		assert.equal(tm.closeTab(t2.id), false);
		assert.equal(tm.getActiveTab()?.id, t1.id);
		assert.equal(tm.listTabs().length, 1);

		// dispose() clears tabs and rejects subsequent mutations
		tm.dispose();
		assert.equal(tm.isDisposed, true);
		assert.equal(tm.count, 0);
		assert.throws(() => tm.switchTab(t1.id), /disposed/);
	} finally {
		cleanup();
	}
});
