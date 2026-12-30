import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApis() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					declarativeContentApi,
					declarativeNetRequestApi,
				} from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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

function makeCtx() {
	const hubCalls = [];
	const workerCalls = [];
	return {
		hubCalls,
		workerCalls,
		method: (fn) => fn,
		event: (name) => ({ api: { name } }),
		listenerError: (err) => {
			throw err;
		},
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			return args[1] ?? [];
		},
		worker: async (ns, name, ...args) => {
			workerCalls.push([ns, name, ...args]);
			return { ok: true };
		},
	};
}

test('declarativeContentApi constructs rule objects and forwards onPageChanged rule ops', async () => {
	const { declarativeContentApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const dc = declarativeContentApi(ctx);

	const matcher = new dc.PageStateMatcher({
		pageUrl: { hostEquals: 'a.test' },
	});
	assert.equal(matcher.instanceType, 'declarativeContent.PageStateMatcher');
	const action = new dc.ShowAction();
	assert.equal(action.instanceType, 'declarativeContent.ShowAction');

	await new Promise((resolve) => {
		dc.onPageChanged.addRules(
			[{ conditions: [matcher], actions: [action] }],
			resolve,
		);
	});
	await new Promise((resolve) => {
		dc.onPageChanged.getRules(resolve);
	});
	await new Promise((resolve) => {
		dc.onPageChanged.removeRules(['r1'], resolve);
	});

	assert.equal(ctx.hubCalls[0][0], 'content.rules');
	assert.equal(ctx.hubCalls[0][1], 'add');
	assert.deepEqual(ctx.hubCalls[1], ['content.rules', 'get', null]);
	assert.deepEqual(ctx.hubCalls[2], ['content.rules', 'remove', ['r1']]);
});

test('declarativeNetRequestApi exposes constants, enums, and worker-delegated methods', async () => {
	const { declarativeNetRequestApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const dnr = declarativeNetRequestApi(ctx);

	assert.equal(dnr.DYNAMIC_RULESET_ID, '_dynamic');
	assert.equal(dnr.SESSION_RULESET_ID, '_session');
	assert.equal(dnr.RuleActionType.BLOCK, 'block');
	assert.equal(dnr.ResourceType.SCRIPT, 'script');
	assert.equal(dnr.HeaderOperation.SET, 'set');
	assert.equal(dnr.RequestMethod.GET, 'get');
	assert.ok(dnr.onRuleMatchedDebug);

	await dnr.getDynamicRules();
	await dnr.updateDynamicRules({ removeRuleIds: [1] });
	await dnr.isRegexSupported({ regex: '^abc$' });
	assert.deepEqual(ctx.workerCalls, [
		['dnr', 'getDynamicRules'],
		['dnr', 'updateDynamicRules', { removeRuleIds: [1] }],
		['dnr', 'isRegexSupported', { regex: '^abc$' }],
	]);
});
