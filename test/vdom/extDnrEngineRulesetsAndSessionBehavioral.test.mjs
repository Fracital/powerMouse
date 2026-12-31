import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('DnrEngine updateEnabledRulesets, getEnabledRulesets, and session rule filter work end to end', async () => {
	const extId = 'a'.repeat(32);
	const base = `chrome-extension://${extId}/`;
	const rs1 = mod.compileStatic(
		[
			{
				id: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||one.test/' },
			},
		],
		{ extensionBase: base, path: 'r1.json', rulesetId: 1 },
	);
	const rs2 = mod.compileStatic(
		[
			{
				id: 2,
				action: { type: 'block' },
				condition: { urlFilter: '||two.test/' },
			},
		],
		{ extensionBase: base, path: 'r2.json', rulesetId: 2 },
	);

	const engine = new mod.DnrEngine();
	engine.install({
		id: extId,
		staticRulesets: [
			{ id: 'rs1', enabled: true, ruleset: rs1.ruleset },
			{ id: 'rs2', enabled: false, ruleset: rs2.ruleset },
		],
		permissions: { declarativeNetRequest: true },
	});

	assert.deepEqual(await engine.getEnabledRulesets(extId), ['rs1']);
	await assert.rejects(
		() => engine.updateEnabledRulesets(extId, { enableRulesetIds: ['bogus'] }),
		/Invalid ruleset id: bogus\./,
	);
	await assert.rejects(
		() => engine.updateEnabledRulesets(extId, { disableRulesetIds: ['bogus'] }),
		/Invalid ruleset id: bogus\./,
	);

	// enableRulesetIds wins over disableRulesetIds when same id is in both
	await engine.updateEnabledRulesets(extId, {
		enableRulesetIds: ['rs2'],
		disableRulesetIds: ['rs1', 'rs2'],
	});
	assert.deepEqual(await engine.getEnabledRulesets(extId), ['rs2']);
	assert.equal(
		engine.beforeRequest({ url: 'https://one.test/a.js', type: 'script' })
			.outcome.type,
		'none',
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://two.test/a.js', type: 'script' })
			.outcome.type,
		'block',
	);

	// session rules with ruleIds filter and removal
	await engine.updateSessionRules(extId, {
		addRules: [
			{
				id: 10,
				action: { type: 'block' },
				condition: { urlFilter: '||s1.test/' },
			},
			{
				id: 11,
				action: { type: 'block' },
				condition: { urlFilter: '||s2.test/' },
			},
		],
	});
	assert.deepEqual(
		(await engine.getSessionRules(extId, { ruleIds: [11] })).map((r) => r.id),
		[11],
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://s1.test/x.js', type: 'script' })
			.outcome.type,
		'block',
	);
	await engine.updateSessionRules(extId, { removeRuleIds: [10] });
	assert.equal(
		engine.beforeRequest({ url: 'https://s1.test/x.js', type: 'script' })
			.outcome.type,
		'none',
	);
});
