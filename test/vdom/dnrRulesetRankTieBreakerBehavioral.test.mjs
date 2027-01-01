import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
				export { compileStatic } from './src/extensions/dnr/compile.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('DnrEngine breaks equal priority ties by numeric RulesetID: static (1+) > _dynamic (0) > _session (-1)', async () => {
	const { DnrEngine, compileStatic } = await loadDnr();
	const staticCompiled = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
		{ path: 'static_1.json', rulesetId: 1 },
	);
	assert.equal(staticCompiled.error, undefined);

	const engine = new DnrEngine();
	const extId = 'a'.repeat(32);
	engine.install({
		id: extId,
		hostPermissions: ['<all_urls>'],
		permissions: { declarativeNetRequest: true },
		staticRulesets: [
			{ id: 'static_1', enabled: true, ruleset: staticCompiled.ruleset },
		],
	});

	await engine.updateSessionRules(extId, {
		addRules: [
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
	});
	await engine.updateDynamicRules(extId, {
		addRules: [
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
	});

	const req = {
		url: 'https://ads.example/script.js',
		initiator: 'https://site.example',
		type: 'script',
		method: 'GET',
		tabId: 1,
		frame: { frameId: 0, parentFrameId: -1 },
	};

	// With static (rank 1), _dynamic (rank 0), and _session (rank -1), static wins.
	const withStatic = engine.beforeRequest(req);
	assert.equal(withStatic.state.actions[0]?.rulesetId, 'static_1');

	// Disabling static leaves _dynamic (0) vs _session (-1): _dynamic wins.
	await engine.updateEnabledRulesets(extId, {
		disableRulesetIds: ['static_1'],
	});
	const dynVsSess = engine.beforeRequest(req);
	assert.equal(dynVsSess.state.actions[0]?.rulesetId, '_dynamic');

	// Higher ruleId or priority still beats ruleset rank.
	await engine.updateSessionRules(extId, {
		removeRuleIds: [1],
		addRules: [
			{
				id: 2,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
	});
	const sameIdOnly = engine.beforeRequest(req);
	assert.equal(sameIdOnly.state.actions[0]?.rulesetId, '_dynamic');

	await engine.updateSessionRules(extId, {
		removeRuleIds: [2],
		addRules: [
			{
				id: 1,
				priority: 2,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
	});
	const higherPriority = engine.beforeRequest(req);
	assert.equal(higherPriority.state.actions[0]?.rulesetId, '_session');
});
