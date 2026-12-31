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

test('DnrEngine updateStaticRules, getDisabledRuleIds, and getAvailableStaticRuleCount control static matching', async () => {
	const extId = 'a'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 2,
				action: { type: 'block' },
				condition: { urlFilter: '||b.example^' },
			},
			{
				id: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||a.example^' },
			},
		],
		{
			extensionBase: `chrome-extension://${extId}/`,
			path: 'r.json',
			rulesetId: 1,
		},
	);
	const engine = new mod.DnrEngine();
	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: { declarativeNetRequest: true },
	});

	await assert.rejects(
		() => engine.getDisabledRuleIds(extId, { rulesetId: 'missing' }),
		/Invalid ruleset id: missing\./,
	);
	await assert.rejects(
		() =>
			engine.updateStaticRules(extId, {
				rulesetId: 'missing',
				disableRuleIds: [1],
			}),
		/Invalid ruleset id: missing\./,
	);

	assert.equal(await engine.getAvailableStaticRuleCount(extId), 330_000 - 2);
	assert.deepEqual(
		await engine.getDisabledRuleIds(extId, { rulesetId: 'rs1' }),
		[],
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://a.example/x.js', type: 'script' })
			.outcome.type,
		'block',
	);

	await engine.updateStaticRules(extId, {
		rulesetId: 'rs1',
		disableRuleIds: [2, 1],
	});
	assert.deepEqual(
		await engine.getDisabledRuleIds(extId, { rulesetId: 'rs1' }),
		[1, 2],
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://a.example/x.js', type: 'script' })
			.outcome.type,
		'none',
	);

	await engine.updateStaticRules(extId, {
		rulesetId: 'rs1',
		enableRuleIds: [1],
	});
	assert.deepEqual(
		await engine.getDisabledRuleIds(extId, { rulesetId: 'rs1' }),
		[2],
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://a.example/x.js', type: 'script' })
			.outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://b.example/x.js', type: 'script' })
			.outcome.type,
		'none',
	);
});
