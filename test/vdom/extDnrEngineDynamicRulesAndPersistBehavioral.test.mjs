import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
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

test('DnrEngine updateDynamicRules, getDynamicRules, persist hook, and uninstall work end to end', async () => {
	const extId = 'a'.repeat(32);
	const saved = [];
	const engine = new mod.DnrEngine({
		persist(id, state) {
			saved.push({ id, dynamicCount: state.dynamicRules?.length ?? 0 });
		},
	});
	engine.install({
		id: extId,
		staticRulesets: [],
		permissions: { declarativeNetRequest: true },
	});

	await engine.updateDynamicRules(extId, {
		addRules: [
			{
				id: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||d1.test/' },
			},
			{
				id: 2,
				action: { type: 'block' },
				condition: { urlFilter: '||d2.test/' },
			},
		],
	});
	assert.deepEqual(
		(await engine.getDynamicRules(extId)).map((r) => r.id),
		[1, 2],
	);
	assert.deepEqual(
		(await engine.getDynamicRules(extId, { ruleIds: [2] })).map((r) => r.id),
		[2],
	);
	assert.equal(
		engine.beforeRequest({ url: 'https://d1.test/a.js', type: 'script' })
			.outcome.type,
		'block',
	);
	assert.deepEqual(saved, [{ id: extId, dynamicCount: 2 }]);

	await engine.updateDynamicRules(extId, { removeRuleIds: [1] });
	assert.equal(
		engine.beforeRequest({ url: 'https://d1.test/a.js', type: 'script' })
			.outcome.type,
		'none',
	);
	assert.deepEqual(saved, [
		{ id: extId, dynamicCount: 2 },
		{ id: extId, dynamicCount: 1 },
	]);

	engine.uninstall(extId);
	assert.equal(
		engine.beforeRequest({ url: 'https://d2.test/a.js', type: 'script' })
			.outcome.type,
		'none',
	);
	await assert.rejects(() => engine.getDynamicRules(extId));
});
