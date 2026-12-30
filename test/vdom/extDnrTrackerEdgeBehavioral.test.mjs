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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('ActionTracker tracks held main frames, commits, transfers removed tabs, and trims expired rules', async () => {
	const { ActionTracker, NON_ACTIVE_TAB_RULE_LIFESPAN_MS, TAB_ID_NONE } =
		await loadTracker();
	let now = 1000;
	const badges = [];
	const debugEvents = [];

	const tracker = new ActionTracker({
		now: () => now,
		canRecord: () => true,
		useBadge: () => true,
		badge: (ext, tab, count) => badges.push([ext, tab, count]),
		debug: (ext, info) => debugEvents.push([ext, info]),
		validTab: (id) => id !== 99,
	});

	// Held main frame (no known tab yet) committed later under tab 5.
	tracker.onRuleMatched(
		{ extensionId: 'ext1', ruleId: 1, rulesetId: 'rs', type: 'block' },
		{
			url: 'https://a.test/',
			type: 'main_frame',
			tabId: TAB_ID_NONE,
			held: 'nav-1',
		},
	);
	assert.equal(tracker.getMatchedRules('ext1', 5).length, 0);
	tracker.onMainFrameCommitted(5, ['ext1'], { held: 'nav-1' });
	assert.equal(tracker.actionCount('ext1', 5), 1);
	assert.equal(tracker.getMatchedRules('ext1', 5)[0].tabId, 5);
	assert.deepEqual(badges[0], ['ext1', 5, 1]);

	// dropHeld discards uncommitted held matches.
	tracker.onRuleMatched(
		{ extensionId: 'ext1', ruleId: 2, rulesetId: 'rs', type: 'block' },
		{
			url: 'https://b.test/',
			type: 'main_frame',
			tabId: TAB_ID_NONE,
			held: 'nav-drop',
		},
	);
	tracker.dropHeld('nav-drop');
	tracker.onMainFrameCommitted(6, ['ext1'], { held: 'nav-drop' });
	assert.equal(tracker.actionCount('ext1', 6), 0);

	// Invalid tabId maps to TAB_ID_NONE.
	tracker.onRuleMatched(
		{ extensionId: 'ext1', ruleId: 3, rulesetId: 'rs', type: 'block' },
		{ url: 'https://c.test/', type: 'script', tabId: 99 },
	);
	assert.equal(
		debugEvents[debugEvents.length - 1][1].request.tabId,
		TAB_ID_NONE,
	);

	// Removing tab 5 transfers its rules to TAB_ID_NONE until lifespan expires.
	tracker.onTabRemoved(5);
	assert.equal(tracker.actionCount('ext1', 5), 0);
	assert.equal(tracker.getMatchedRules('ext1', TAB_ID_NONE).length, 2);

	now += NON_ACTIVE_TAB_RULE_LIFESPAN_MS + 1;
	assert.equal(tracker.getMatchedRules('ext1', TAB_ID_NONE).length, 0);

	// incrementActionCount clamps at 0 and emits badge updates only on change.
	const beforeBadges = badges.length;
	tracker.incrementActionCount('ext1', 7, -5);
	assert.equal(badges.length, beforeBadges);
	tracker.incrementActionCount('ext1', 7, 3);
	assert.equal(tracker.actionCount('ext1', 7), 3);
	tracker.incrementActionCount('ext1', 7, -10);
	assert.equal(tracker.actionCount('ext1', 7), 0);

	// clearExtension drops all tracked entries for that extension.
	tracker.onRuleMatched(
		{ extensionId: 'ext1', ruleId: 4, rulesetId: 'rs', type: 'block' },
		{ url: 'https://d.test/', type: 'script', tabId: 7 },
	);
	tracker.clearExtension('ext1');
	assert.equal(tracker.actionCount('ext1', 7), 0);
	assert.equal(tracker.getMatchedRules('ext1').length, 0);
});
