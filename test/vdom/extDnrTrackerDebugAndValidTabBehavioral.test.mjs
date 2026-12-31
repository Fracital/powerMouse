import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ActionTracker } from './src/extensions/dnr/tracker.ts';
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

test('ActionTracker emits debug with normalized details, remaps invalid tabs, and respects canRecord', () => {
	const debugEvents = [];
	const badges = [];
	const tracker = new mod.ActionTracker({
		now: () => 5000,
		validTab: (tabId) => tabId === 4,
		canRecord: (extId, tabId) => extId === 'ext-ok' && tabId !== -1,
		useBadge: () => true,
		badge: (extId, tabId, count) => badges.push([extId, tabId, count]),
		debug: (extId, info) => debugEvents.push({ extId, info }),
	});

	// Invalid tab 99 remapped to -1; canRecord false -> debug still fires, not recorded
	tracker.onRuleMatched(
		{
			extensionId: 'ext-ok',
			ruleId: 1,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{
			url: 'https://gone.test/',
			type: 'main_frame',
			tabId: 99,
			method: 'post',
			initiator: 'https://src.test',
			documentId: 'doc-1',
		},
	);
	assert.equal(debugEvents.length, 1);
	assert.equal(debugEvents[0].info.request.tabId, -1);
	assert.equal(debugEvents[0].info.request.method, 'POST');
	assert.equal(debugEvents[0].info.request.frameId, 0);
	assert.equal(debugEvents[0].info.request.initiator, 'https://src.test');
	assert.equal(debugEvents[0].info.request.documentId, 'doc-1');
	assert.deepEqual(tracker.getMatchedRules('ext-ok', -1, 0), []);

	// Valid tab 4 with canRecord true records and updates badge
	tracker.onRuleMatched(
		{
			extensionId: 'ext-ok',
			ruleId: 2,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://ok.test/a.js', type: 'script', tabId: 4 },
	);
	assert.equal(debugEvents[1].info.request.frameId, -1);
	assert.deepEqual(tracker.getMatchedRules('ext-ok', 4, 0), [
		{ rule: { ruleId: 2, rulesetId: 'rs1' }, tabId: 4, timeStamp: 5000 },
	]);
	assert.deepEqual(badges, [['ext-ok', 4, 1]]);

	tracker.incrementActionCount('ext-ok', 4, 3);
	assert.deepEqual(badges[1], ['ext-ok', 4, 4]);
});
