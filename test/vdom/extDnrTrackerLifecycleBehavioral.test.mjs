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

test('ActionTracker holds main_frame matches until commit, rewrites held tabId, and transfers removed tab rules', () => {
	const badges = [];
	const tracker = new mod.ActionTracker({
		now: () => 1000,
		canRecord: () => true,
		useBadge: () => true,
		badge: (extId, tabId, count) => badges.push([extId, tabId, count]),
	});

	// Held main_frame with no tabId yet
	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 7,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://nav.test/', type: 'main_frame', held: 'nav-1' },
	);
	assert.deepEqual(tracker.getMatchedRules('e1', undefined, 0), []);

	// Commit reassigns rule.tabId to 12 and updates badge
	tracker.onMainFrameCommitted(12, ['e1'], { held: 'nav-1' });
	assert.deepEqual(tracker.getMatchedRules('e1', 12, 0), [
		{ rule: { ruleId: 7, rulesetId: 'rs1' }, tabId: 12, timeStamp: 1000 },
	]);
	assert.deepEqual(badges, [['e1', 12, 1]]);

	// Removing tab 12 moves its recorded rules to unknown tab (-1)
	tracker.onTabRemoved(12);
	assert.deepEqual(tracker.getMatchedRules('e1', 12, 0), []);
	assert.deepEqual(
		tracker.getMatchedRules('e1', -1, 0).map((r) => r.rule.ruleId),
		[7],
	);

	// dropHeld and clearPending discard uncommitted main_frame entries
	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 8,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://nav2.test/', type: 'main_frame', held: 'nav-2' },
	);
	tracker.dropHeld('nav-2');
	tracker.onMainFrameCommitted(13, ['e1'], { held: 'nav-2' });
	assert.deepEqual(tracker.getMatchedRules('e1', 13, 0), []);

	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 9,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://nav3.test/', type: 'main_frame', tabId: 14 },
	);
	tracker.clearPending(14);
	tracker.onMainFrameCommitted(14, ['e1']);
	assert.deepEqual(tracker.getMatchedRules('e1', 14, 0), []);

	// clearExtension wipes all remaining tracked entries
	tracker.clearExtension('e1');
	assert.deepEqual(tracker.getMatchedRules('e1', undefined, 0), []);
});
