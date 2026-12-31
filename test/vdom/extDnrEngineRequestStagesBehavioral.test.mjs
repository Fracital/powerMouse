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

function makeHeaderList(entries) {
	const map = new Map(entries);
	return {
		get: (k) => (map.has(k) ? map.get(k) : null),
		has: (k) => map.has(k),
		set: (k, v) => map.set(k, v),
		delete: (k) => map.delete(k),
	};
}

test('DnrEngine active, beforeRequest, beforeSendHeaders, and tracker record matched rules across stages', async () => {
	const extId = 'a'.repeat(32);
	const base = `chrome-extension://${extId}/`;
	const engine = new mod.DnrEngine();
	assert.equal(engine.active, false);

	const compiled = mod.compileStatic(
		[
			{
				id: 1,
				action: { type: 'upgradeScheme' },
				condition: { urlFilter: '||up.test/' },
			},
			{
				id: 2,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-added', operation: 'set', value: 'yes' },
						{ header: 'x-drop', operation: 'remove' },
					],
				},
				condition: { urlFilter: '||hdr.test/' },
			},
		],
		{ extensionBase: base, path: 'r.json', rulesetId: 1 },
	);

	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});
	assert.equal(engine.active, true);

	const upgraded = engine.beforeRequest({
		url: 'http://up.test/a.js',
		type: 'script',
		tabId: 3,
	});
	assert.equal(upgraded.outcome.type, 'redirect');
	assert.equal(upgraded.outcome.redirectUrl, 'https://up.test/a.js');

	const hdrState = engine.beforeRequest({
		url: 'https://hdr.test/api',
		type: 'xmlhttprequest',
		tabId: 3,
	});
	assert.equal(hdrState.outcome.type, 'none');

	const headers = makeHeaderList([['x-drop', 'bye']]);
	const applied = engine.beforeSendHeaders(hdrState.state, headers);
	assert.equal(applied.length, 1);
	assert.equal(headers.get('x-added'), 'yes');
	assert.equal(headers.has('x-drop'), false);
	assert.ok(hdrState.state.requestHeaderOps.has('x-added'));

	const matched = await engine.getMatchedRules(extId, { tabId: 3 }, true);
	assert.deepEqual(
		matched.rulesMatchedInfo.map((m) => m.rule.ruleId).sort((a, b) => a - b),
		[1, 2],
	);
});
