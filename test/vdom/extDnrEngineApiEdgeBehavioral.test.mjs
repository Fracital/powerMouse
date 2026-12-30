import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
				export { compileStatic } from './src/extensions/dnr/compile.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('DnrEngine supports isRegexSupported, updateStaticRules, getDisabledRuleIds, and testMatchOutcome', async () => {
	const { DnrEngine, compileStatic } = await loadEngine();
	const extId = 'a'.repeat(32);
	const engine = new DnrEngine();

	const compiled = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||blocked.test^', resourceTypes: ['script'] },
			},
			{
				id: 2,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||other.test^', resourceTypes: ['script'] },
			},
		],
		{
			path: 'rules.json',
			rulesetId: 1,
			extensionId: extId,
			extensionBase: `chrome-extension://${extId}/`,
		},
	);

	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});

	assert.deepEqual(await engine.getEnabledRulesets(extId), ['rs1']);
	assert.ok((await engine.getAvailableStaticRuleCount(extId)) > 0);

	// isRegexSupported accepts RE2 and rejects lookaheads.
	const okRe = await engine.isRegexSupported({ regex: '^https://a\\.test/.*' });
	assert.equal(okRe.isSupported, true);
	const badRe = await engine.isRegexSupported({ regex: '(?=lookahead)' });
	assert.equal(badRe.isSupported, false);
	assert.equal(badRe.reason, 'syntaxError');

	// testMatchOutcome sees rule 1 before disabling it, and misses after.
	const before = await engine.testMatchOutcome(extId, {
		url: 'https://blocked.test/app.js',
		type: 'script',
		initiator: 'https://site.test/',
		method: 'get',
	});
	assert.equal(before.matchedRules.length, 1);
	assert.equal(before.matchedRules[0].ruleId, 1);

	await engine.updateStaticRules(extId, {
		rulesetId: 'rs1',
		disableRuleIds: [1],
	});
	assert.deepEqual(
		await engine.getDisabledRuleIds(extId, { rulesetId: 'rs1' }),
		[1],
	);

	const after = await engine.testMatchOutcome(extId, {
		url: 'https://blocked.test/app.js',
		type: 'script',
		initiator: 'https://site.test/',
		method: 'get',
	});
	assert.equal(after.matchedRules.length, 0);

	// Re-enabling rule 1 restores matching.
	await engine.updateStaticRules(extId, {
		rulesetId: 'rs1',
		enableRuleIds: [1],
	});
	assert.deepEqual(
		await engine.getDisabledRuleIds(extId, { rulesetId: 'rs1' }),
		[],
	);

	// Invalid ruleset id rejects.
	await assert.rejects(
		() =>
			engine.updateStaticRules(extId, {
				rulesetId: 'nope',
				disableRuleIds: [1],
			}),
		/Invalid ruleset id/,
	);

	engine.uninstall(extId);
	assert.equal(engine.matcherOf(extId), undefined);
});
