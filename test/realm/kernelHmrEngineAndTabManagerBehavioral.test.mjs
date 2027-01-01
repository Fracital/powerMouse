import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('HmrEngine extracts dependencies, hot-updates modules, and rolls back on compile error', async () => {
	const { extractModuleDependencies, HmrEngine } = await loadModule(
		'src/kernel/HmrEngine.ts',
	);

	const deps = extractModuleDependencies(`
		import a from './a';
		const b = require('./b');
		export { c } from './c';
	`);
	assert.deepEqual(deps, ['./b', './a', './c']);

	const engine = new HmrEngine();
	engine.loadModule('/mod.js', 'exports.count = 1;');
	assert.equal(engine.getModule('/mod.js').exports.count, 1);

	const ok = engine.updateModule('/mod.js', 'exports.count = 2;');
	assert.equal(ok.ok, true);
	assert.equal(engine.getModule('/mod.js').exports.count, 2);

	const bad = engine.updateModule('/mod.js', 'exports.count = {{{;');
	assert.equal(bad.ok, false);
	assert.equal(bad.rolledBack, true);
	assert.equal(engine.getModule('/mod.js').exports.count, 2);
	engine.dispose();
});

test('TabManager generates escaped homepage HTML and manages tab navigation and freezing', async () => {
	const { STOMP_HOMEPAGE_URL, generateStompHomepageHtml, TabManager } =
		await loadModule('src/kernel/TabManager.ts');

	const html = generateStompHomepageHtml({
		title: 'Test <script>alert(1)</script>',
	});
	assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
	assert.match(html, /&lt;script&gt;/);

	const mgr = new TabManager();
	const tab1 = await mgr.createTab({ url: STOMP_HOMEPAGE_URL });
	const tab2 = await mgr.createTab({ url: 'https://example.com/' });

	assert.equal(mgr.getTab(tab1.id).id, tab1.id);
	assert.equal(mgr.getActiveTab().id, tab2.id);

	await mgr.navigate(tab2.id, 'https://example.com/page2');
	assert.equal(mgr.getTab(tab2.id).url, 'https://example.com/page2');
	await mgr.back(tab2.id);
	assert.equal(mgr.getTab(tab2.id).url, 'https://example.com/');

	const frozen = mgr.freezeBackgroundTabs({ idleMs: 0 });
	assert.ok(frozen.includes(tab1.id));
	assert.equal(mgr.getTab(tab1.id).state, 'frozen');
	assert.equal(mgr.getTab(tab2.id).state, 'active');

	mgr.dispose();
});
