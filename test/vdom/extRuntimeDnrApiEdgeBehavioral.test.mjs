import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { declarativeNetRequestApi } from './src/extensions/runtime/api.ts';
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

test('declarativeNetRequestApi exposes constants/enums, clones options, omits undefined, and returns void on updates', async () => {
	const { declarativeNetRequestApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const calls = [];
	const ctx = {
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		worker: async (...args) => {
			calls.push(args);
			return [{ id: 1 }];
		},
	};

	const dnr = declarativeNetRequestApi(ctx);
	assert.equal(dnr.MAX_NUMBER_OF_RULES, 330_000);
	assert.equal(dnr.GUARANTEED_MINIMUM_STATIC_RULES, 30_000);
	assert.equal(dnr.MAX_NUMBER_OF_DYNAMIC_RULES, 30_000);
	assert.equal(dnr.MAX_NUMBER_OF_SESSION_RULES, 5000);
	assert.equal(dnr.DYNAMIC_RULESET_ID, '_dynamic');
	assert.equal(dnr.SESSION_RULESET_ID, '_session');
	assert.equal(dnr.RuleActionType.ALLOW_ALL_REQUESTS, 'allowAllRequests');
	assert.equal(dnr.ResourceType.WEBSOCKET, 'websocket');
	assert.equal(dnr.DomainType.THIRD_PARTY, 'thirdParty');
	assert.equal(dnr.HeaderOperation.APPEND, 'append');
	assert.equal(dnr.RequestMethod.PATCH, 'patch');
	assert.equal(
		dnr.onRuleMatchedDebug.name,
		'declarativeNetRequest.onRuleMatchedDebug',
	);

	// Void update methods return undefined and clone input payload.
	const payload = { addRules: [{ id: 1 }], removeRuleIds: [2] };
	assert.equal(await dnr.updateDynamicRules(payload), undefined);
	payload.removeRuleIds.push(99);
	assert.deepEqual(calls[0], [
		'dnr',
		'updateDynamicRules',
		{ addRules: [{ id: 1 }], removeRuleIds: [2] },
	]);
	assert.equal(await dnr.updateSessionRules({}), undefined);
	assert.equal(await dnr.updateEnabledRulesets({}), undefined);
	assert.equal(await dnr.updateStaticRules({ rulesetId: 'rs' }), undefined);
	assert.equal(
		await dnr.setExtensionActionOptions({
			displayActionCountAsBadgeText: true,
		}),
		undefined,
	);

	// Undefined options are omitted when forwarded to ctx.worker.
	assert.deepEqual(await dnr.getDynamicRules(), [{ id: 1 }]);
	assert.deepEqual(calls[calls.length - 1], ['dnr', 'getDynamicRules']);
	await dnr.getSessionRules();
	await dnr.getEnabledRulesets();
	await dnr.getAvailableStaticRuleCount();
	await dnr.getDisabledRuleIds({ rulesetId: 'rs' });
	await dnr.isRegexSupported({ regex: '^a$' });
	await dnr.getMatchedRules({ tabId: 1 });
	await dnr.testMatchOutcome({ url: 'https://a.test/', type: 'script' });

	assert.deepEqual(calls.slice(5), [
		['dnr', 'getDynamicRules'],
		['dnr', 'getSessionRules'],
		['dnr', 'getEnabledRulesets'],
		['dnr', 'getAvailableStaticRuleCount'],
		['dnr', 'getDisabledRuleIds', { rulesetId: 'rs' }],
		['dnr', 'isRegexSupported', { regex: '^a$' }],
		['dnr', 'getMatchedRules', { tabId: 1 }],
		['dnr', 'testMatchOutcome', { url: 'https://a.test/', type: 'script' }],
	]);
});
