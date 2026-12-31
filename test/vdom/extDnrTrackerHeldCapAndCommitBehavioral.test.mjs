import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ActionTracker } from './src/extensions/dnr/tracker.ts';
				export { TAB_ID_NONE } from './src/extensions/dnr/types.ts';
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

function makeAction(extensionId, ruleId, type = 'redirect') {
	return {
		type,
		extensionId,
		rulesetId: 'rs1',
		ruleId,
		priority: 1,
		rank: 1,
	};
}

test('ActionTracker holds unknown-tab main_frame matches, rewrites tabId on commit, and supports dropHeld', () => {
	let clock = 1000;
	const badges = [];
	const tracker = new mod.ActionTracker({
		now: () => clock,
		canRecord: () => true,
		useBadge: () => true,
		badge: (ext, tab, count) => badges.push({ ext, tab, count }),
	});

	tracker.onRuleMatched(makeAction('ext-1', 10, 'redirect'), {
		url: 'https://a.test/',
		type: 'main_frame',
		method: 'GET',
		tabId: mod.TAB_ID_NONE,
		held: 'nav-1',
	});
	tracker.onRuleMatched(makeAction('ext-1', 11, 'allow'), {
		url: 'https://a.test/',
		type: 'main_frame',
		method: 'GET',
		tabId: mod.TAB_ID_NONE,
		held: 'nav-1',
	});

	// Before commit, nothing is recorded on tab 42.
	assert.deepEqual(tracker.getMatchedRules('ext-1', 42), []);

	clock = 2000;
	tracker.onMainFrameCommitted(42, ['ext-1'], { held: 'nav-1' });
	const rules = tracker.getMatchedRules('ext-1', 42);
	assert.equal(rules.length, 2);
	assert.equal(rules[0].tabId, 42);
	assert.equal(rules[1].tabId, 42);
	assert.deepEqual(badges, [{ ext: 'ext-1', tab: 42, count: 1 }]);

	// dropHeld discards held matches so commit produces empty rules and count 0.
	tracker.onRuleMatched(makeAction('ext-1', 20, 'block'), {
		url: 'https://b.test/',
		type: 'main_frame',
		method: 'GET',
		tabId: mod.TAB_ID_NONE,
		held: 'nav-2',
	});
	tracker.dropHeld('nav-2');
	tracker.onMainFrameCommitted(43, ['ext-1'], { held: 'nav-2' });
	assert.deepEqual(tracker.getMatchedRules('ext-1', 43), []);
	assert.deepEqual(badges[1], { ext: 'ext-1', tab: 43, count: 0 });
});

test('ActionTracker evicts the oldest held entry past the 256 cap', () => {
	const tracker = new mod.ActionTracker({
		now: () => 500,
		canRecord: () => true,
	});

	for (let i = 0; i < 257; i++) {
		tracker.onRuleMatched(makeAction('ext-cap', i + 1, 'block'), {
			url: `https://h${i}.test/`,
			type: 'main_frame',
			method: 'GET',
			tabId: mod.TAB_ID_NONE,
			held: `h-${i}`,
		});
	}

	tracker.onMainFrameCommitted(1, ['ext-cap'], { held: 'h-0' });
	assert.deepEqual(tracker.getMatchedRules('ext-cap', 1), []);

	tracker.onMainFrameCommitted(2, ['ext-cap'], { held: 'h-256' });
	const newest = tracker.getMatchedRules('ext-cap', 2);
	assert.equal(newest.length, 1);
	assert.equal(newest[0].rule.ruleId, 257);
	assert.equal(newest[0].tabId, 2);
});
