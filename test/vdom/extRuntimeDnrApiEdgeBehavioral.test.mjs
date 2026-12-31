import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export {
					declarativeNetRequestApi,
					webNavigationApi,
				} from './src/extensions/runtime/api.ts';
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
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx() {
	const calls = [];
	const events = new Map();
	return {
		calls,
		ext: {
			id: 'a'.repeat(32),
			name: 'DnrNavExt',
			manifest: { manifest_version: 3 },
		},
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: (name) => {
			if (!events.has(name)) events.set(name, { api: { name }, dispatch() {} });
			return events.get(name);
		},
		worker: async (area, name, ...args) => {
			calls.push({ kind: 'worker', area, name, args });
			if (name === 'getAvailableStaticRuleCount') return 30_000;
			if (name === 'isRegexSupported') return { isSupported: true };
			return 'ignored-for-void';
		},
		hub: async (name, ...args) => {
			calls.push({ kind: 'hub', name, args });
			if (name === 'webNavigation.getFrame')
				return { url: 'https://example.com/' };
			if (name === 'webNavigation.getAllFrames') return [{ frameId: 0 }];
			return null;
		},
	};
}

test('declarativeNetRequestApi exposes constants/enums, clones options, and preserves voidResult', async () => {
	const ctx = makeCtx();
	const dnr = mod.declarativeNetRequestApi(ctx);

	assert.equal(dnr.DYNAMIC_RULESET_ID, '_dynamic');
	assert.equal(dnr.SESSION_RULESET_ID, '_session');
	assert.equal(dnr.MAX_NUMBER_OF_DYNAMIC_RULES, 30_000);
	assert.equal(dnr.RuleActionType.MODIFY_HEADERS, 'modifyHeaders');
	assert.equal(dnr.ResourceType.XMLHTTPREQUEST, 'xmlhttprequest');
	assert.equal(dnr.DomainType.THIRD_PARTY, 'thirdParty');
	assert.equal(dnr.HeaderOperation.APPEND, 'append');
	assert.equal(dnr.RequestMethod.POST, 'post');
	assert.equal(
		dnr.onRuleMatchedDebug.name,
		'declarativeNetRequest.onRuleMatchedDebug',
	);

	const opts = { removeRuleIds: [1] };
	assert.equal(await dnr.updateDynamicRules(opts), undefined);
	assert.equal(await dnr.getDynamicRules(), 'ignored-for-void');
	assert.equal(await dnr.updateSessionRules({ addRules: [] }), undefined);
	assert.equal(
		await dnr.updateEnabledRulesets({ enableRulesetIds: ['r'] }),
		undefined,
	);
	assert.equal(await dnr.updateStaticRules({ rulesetId: 'r' }), undefined);
	assert.equal(
		await dnr.setExtensionActionOptions({
			displayActionCountAsBadgeText: true,
		}),
		undefined,
	);
	assert.equal(await dnr.getAvailableStaticRuleCount(), 30_000);
	assert.deepEqual(await dnr.isRegexSupported({ regex: '^abc$' }), {
		isSupported: true,
	});

	assert.notEqual(ctx.calls[0].args[0], opts);
	assert.deepEqual(ctx.calls[0], {
		kind: 'worker',
		area: 'dnr',
		name: 'updateDynamicRules',
		args: [{ removeRuleIds: [1] }],
	});
	assert.deepEqual(ctx.calls[1], {
		kind: 'worker',
		area: 'dnr',
		name: 'getDynamicRules',
		args: [],
	});
});

test('webNavigationApi exposes transition enums and forwards frame lookups', async () => {
	const ctx = makeCtx();
	const nav = mod.webNavigationApi(ctx);

	assert.equal(nav.TransitionType.AUTO_SUBFRAME, 'auto_subframe');
	assert.equal(nav.TransitionQualifier.FROM_ADDRESS_BAR, 'from_address_bar');
	assert.equal(nav.onCompleted.name, 'webNavigation.onCompleted');

	assert.deepEqual(
		await nav.getFrame({ tabId: 3, frameId: 2, documentId: 'doc-1' }),
		{ url: 'https://example.com/' },
	);
	assert.deepEqual(await nav.getAllFrames({ tabId: 3 }), [{ frameId: 0 }]);

	assert.deepEqual(ctx.calls, [
		{ kind: 'hub', name: 'webNavigation.getFrame', args: [3, 2, 'doc-1'] },
		{ kind: 'hub', name: 'webNavigation.getAllFrames', args: [3] },
	]);
});
