import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine, compileStatic } from './src/extensions/dnr/index.ts';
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

function mapHeaders(init) {
	const m = new Map(init);
	return {
		get: (k) => (m.has(k) ? m.get(k) : null),
		has: (k) => m.has(k),
		set: (k, v) => m.set(k, v),
		delete: (k) => m.delete(k),
	};
}

test('DnrEngine beforeSendHeaders applies changes in place, skips no-op removes, and resolves conflicts by priority', async () => {
	const extHigh = 'c'.repeat(32);
	const extLow = 'd'.repeat(32);

	const highSet = mod.compileStatic(
		[
			{
				id: 1,
				priority: 5,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-shared', operation: 'set', value: 'high' },
						{ header: 'x-missing', operation: 'remove' },
					],
				},
				condition: { urlFilter: '||hdr.example^' },
			},
		],
		{ extensionBase: `chrome-extension://${extHigh}/`, path: 'rules.json' },
	);
	const lowSet = mod.compileStatic(
		[
			{
				id: 2,
				priority: 1,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-shared', operation: 'set', value: 'low' },
					],
				},
				condition: { urlFilter: '||hdr.example^' },
			},
		],
		{ extensionBase: `chrome-extension://${extLow}/`, path: 'rules.json' },
	);
	assert.equal(highSet.error, undefined);
	assert.equal(lowSet.error, undefined);

	const engine = new mod.DnrEngine();
	engine.install({
		id: extLow,
		installTime: 10,
		staticRulesets: [{ id: 'rs', enabled: true, ruleset: lowSet.ruleset }],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});
	engine.install({
		id: extHigh,
		installTime: 20,
		staticRulesets: [{ id: 'rs', enabled: true, ruleset: highSet.ruleset }],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});

	const { state } = engine.beforeRequest({
		url: 'https://hdr.example/api',
		type: 'xmlhttprequest',
		tabId: 3,
	});
	const headers = mapHeaders([]);
	const applied = engine.beforeSendHeaders(state, headers);
	assert.equal(headers.get('x-shared'), 'high');
	assert.equal(applied.length, 1);
	assert.equal(applied[0].extensionId, extHigh);
	assert.ok(state.requestHeaderOps?.has('x-shared'));

	const highMatched = await engine.getMatchedRules(extHigh, { tabId: 3 });
	assert.equal(highMatched.rulesMatchedInfo.length, 1);
	const lowMatched = await engine.getMatchedRules(extLow, { tabId: 3 });
	assert.equal(lowMatched.rulesMatchedInfo.length, 0);

	// No-op remove of an absent header returns empty applied actions.
	const noopEngine = new mod.DnrEngine();
	const noopCompiled = mod.compileStatic(
		[
			{
				id: 9,
				priority: 1,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [{ header: 'x-absent', operation: 'remove' }],
				},
				condition: { urlFilter: '||noop.example^' },
			},
		],
		{ extensionBase: `chrome-extension://${extHigh}/`, path: 'rules.json' },
	);
	noopEngine.install({
		id: extHigh,
		staticRulesets: [
			{ id: 'rs', enabled: true, ruleset: noopCompiled.ruleset },
		],
		permissions: { declarativeNetRequest: true },
	});
	const { state: noopState } = noopEngine.beforeRequest({
		url: 'https://noop.example/',
		type: 'xmlhttprequest',
		tabId: 4,
	});
	assert.deepEqual(noopEngine.beforeSendHeaders(noopState, mapHeaders([])), []);
});
