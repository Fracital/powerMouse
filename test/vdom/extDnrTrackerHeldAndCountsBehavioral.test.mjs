import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadTracker() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ActionTracker } from './src/extensions/dnr/tracker.ts';
				export {
					NON_ACTIVE_TAB_RULE_LIFESPAN_MS,
					TAB_ID_NONE,
				} from './src/extensions/dnr/types.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('ActionTracker routes held main_frame matches, drops stale held/pending entries, and clears per extension', async () => {
	const { ActionTracker, TAB_ID_NONE } = await loadTracker();
	const now = 1000;
	const badges = [];
	const tracker = new ActionTracker({
		now: () => now,
		canRecord: () => true,
		useBadge: (ext) => ext === 'ext-a',
		badge: (ext, tab, count) => badges.push([ext, tab, count]),
	});

	// Held main_frame matches move to tracked tab on commit with rewritten tabId and badge update.
	tracker.onRuleMatched(
		{ extensionId: 'ext-a', ruleId: 10, rulesetId: 'rs', type: 'block' },
		{
			url: 'https://example.test/',
			type: 'main_frame',
			tabId: TAB_ID_NONE,
			held: 'nav-1',
		},
	);
	tracker.onRuleMatched(
		{ extensionId: 'ext-a', ruleId: 11, rulesetId: 'rs', type: 'allow' },
		{
			url: 'https://example.test/',
			type: 'main_frame',
			tabId: TAB_ID_NONE,
			held: 'nav-1',
		},
	);
	// Before commit, tracked rules are empty.
	assert.equal(tracker.getMatchedRules('ext-a', 7).length, 0);

	tracker.onMainFrameCommitted(7, ['ext-a'], { held: 'nav-1' });
	const committed = tracker.getMatchedRules('ext-a', 7);
	assert.equal(committed.length, 2);
	assert.equal(committed[0].tabId, 7);
	// Allow rule is recorded but not counted in actionCount.
	assert.equal(tracker.actionCount('ext-a', 7), 1);
	assert.deepEqual(badges, [['ext-a', 7, 1]]);

	// dropHeld removes matching held entries before commit.
	tracker.onRuleMatched(
		{ extensionId: 'ext-a', ruleId: 12, rulesetId: 'rs', type: 'block' },
		{
			url: 'https://drop.test/',
			type: 'main_frame',
			tabId: TAB_ID_NONE,
			held: 'nav-drop',
		},
	);
	tracker.dropHeld('nav-drop');
	tracker.onMainFrameCommitted(8, ['ext-a'], { held: 'nav-drop' });
	assert.equal(tracker.getMatchedRules('ext-a', 8).length, 0);
	assert.equal(tracker.actionCount('ext-a', 8), 0);

	// clearPending clears uncommitted matches without affecting committed tab rules.
	tracker.onRuleMatched(
		{ extensionId: 'ext-a', ruleId: 13, rulesetId: 'rs', type: 'block' },
		{ url: 'https://pending.test/', type: 'main_frame', tabId: 7 },
	);
	tracker.clearPending(7);
	assert.equal(tracker.getMatchedRules('ext-a', 7).length, 2);

	// clearExtension wipes only the specified extension across tracked/pending/held.
	tracker.onRuleMatched(
		{ extensionId: 'ext-b', ruleId: 20, rulesetId: 'rs', type: 'block' },
		{ url: 'https://keep.test/', type: 'script', tabId: 7 },
	);
	tracker.clearExtension('ext-a');
	assert.equal(tracker.getMatchedRules('ext-a').length, 0);
	assert.equal(tracker.getMatchedRules('ext-b', 7).length, 1);
});

test('ActionTracker clamps incrementActionCount, transfers removed tab rules, trims expired unknown tab rules, and clones output', async () => {
	const { ActionTracker, NON_ACTIVE_TAB_RULE_LIFESPAN_MS, TAB_ID_NONE } =
		await loadTracker();
	let now = 5000;
	const badges = [];
	const tracker = new ActionTracker({
		now: () => now,
		canRecord: () => true,
		badge: (ext, tab, count) => badges.push([ext, tab, count]),
	});

	// Clamping at 0 does not emit redundant badge updates.
	tracker.incrementActionCount('ext-1', 3, -5);
	assert.equal(tracker.actionCount('ext-1', 3), 0);
	assert.equal(badges.length, 0);

	tracker.incrementActionCount('ext-1', 3, 2);
	tracker.incrementActionCount('ext-1', 3, -10);
	assert.equal(tracker.actionCount('ext-1', 3), 0);
	assert.deepEqual(badges, [
		['ext-1', 3, 2],
		['ext-1', 3, 0],
	]);

	// Match a subresource rule, verify returned rule object is cloned.
	tracker.onRuleMatched(
		{ extensionId: 'ext-1', ruleId: 42, rulesetId: 'rs1', type: 'block' },
		{ url: 'https://a.test/s.js', type: 'script', tabId: 3 },
	);
	const copy = tracker.getMatchedRules('ext-1', 3);
	copy[0].rule.ruleId = 999;
	assert.equal(tracker.getMatchedRules('ext-1', 3)[0].rule.ruleId, 42);

	// onTabRemoved moves rules to TAB_ID_NONE and clears tab 3.
	tracker.onTabRemoved(3);
	assert.equal(tracker.getMatchedRules('ext-1', 3).length, 0);
	assert.equal(tracker.getMatchedRules('ext-1', TAB_ID_NONE).length, 1);

	// minTimeStamp filters out older matches.
	assert.equal(
		tracker.getMatchedRules('ext-1', TAB_ID_NONE, now + 1).length,
		0,
	);

	// Expired TAB_ID_NONE rules are trimmed once lifespan elapses.
	now += NON_ACTIVE_TAB_RULE_LIFESPAN_MS;
	assert.equal(tracker.getMatchedRules('ext-1', TAB_ID_NONE).length, 0);
});
