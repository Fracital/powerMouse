import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine, compileStatic } from './src/extensions/dnr/index.ts';
				export { TAB_ID_NONE } from './src/extensions/dnr/types.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('DnrEngine places held main_frame matches, drops unplaced ones, moves onTabRemoved, and clears matcherOf on uninstall', async () => {
	const extId = 'a'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 7,
				priority: 1,
				action: {
					type: 'redirect',
					redirect: { url: 'https://safe.example/' },
				},
				condition: {
					urlFilter: '||held.example^',
					resourceTypes: ['main_frame'],
				},
			},
		],
		{
			extensionBase: `chrome-extension://${extId}/`,
			path: 'rules.json',
		},
	);
	assert.equal(compiled.error, undefined);

	const engine = new mod.DnrEngine();
	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});
	assert.ok(engine.matcherOf(extId));

	engine.beforeRequest({
		url: 'https://held.example/one',
		type: 'main_frame',
		tabId: mod.TAB_ID_NONE,
		held: 'nav-ok',
	});
	engine.onMainFramePlaced(12, 'nav-ok');
	const placed = await engine.getMatchedRules(extId, { tabId: 12 });
	assert.equal(placed.rulesMatchedInfo.length, 1);
	assert.equal(placed.rulesMatchedInfo[0].rule.ruleId, 7);
	assert.equal(placed.rulesMatchedInfo[0].tabId, 12);

	engine.beforeRequest({
		url: 'https://held.example/two',
		type: 'main_frame',
		tabId: mod.TAB_ID_NONE,
		held: 'nav-drop',
	});
	engine.onHeldDropped('nav-drop');
	engine.onMainFramePlaced(13, 'nav-drop');
	const dropped = await engine.getMatchedRules(extId, { tabId: 13 });
	assert.equal(dropped.rulesMatchedInfo.length, 0);

	// onTabRemoved clears tab 12 and retains rule under TAB_ID_NONE.
	engine.onTabRemoved(12);
	const afterClose = await engine.getMatchedRules(extId, { tabId: 12 });
	assert.equal(afterClose.rulesMatchedInfo.length, 0);
	const unknownTab = await engine.getMatchedRules(extId, {
		tabId: mod.TAB_ID_NONE,
	});
	assert.equal(unknownTab.rulesMatchedInfo.length, 1);

	engine.uninstall(extId);
	assert.equal(engine.matcherOf(extId), undefined);
});
