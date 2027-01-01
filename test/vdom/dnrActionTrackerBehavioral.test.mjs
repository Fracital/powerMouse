import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTracker() {
	const built = await esbuild.build({
		entryPoints: ['src/extensions/dnr/tracker.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('ActionTracker tracks counts, badges, pending/held commits, trim expiry, and clearExtension', async () => {
	const { ActionTracker } = await loadTracker();
	let now = 1_000_000;
	const debugEvents = [];
	const badgeEvents = [];

	const tracker = new ActionTracker({
		now: () => now,
		canRecord: () => true,
		validTab: (tabId) => tabId === 1 || tabId === 2,
		useBadge: () => true,
		debug: (extensionId, info) => debugEvents.push({ extensionId, info }),
		badge: (extensionId, tabId, count) =>
			badgeEvents.push({ extensionId, tabId, count }),
	});

	// Block increments action count and badge; allow records rule without incrementing count.
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 1, rulesetId: 'rs1', type: 'block' },
		{
			requestId: 'r1',
			url: 'https://ads.test/a.js',
			method: 'get',
			initiator: 'https://page.test',
			documentId: 'doc1',
			tabId: 1,
			type: 'script',
		},
	);
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 2, rulesetId: 'rs1', type: 'allow' },
		{
			requestId: 'r2',
			url: 'https://page.test/ok.js',
			tabId: 1,
			type: 'script',
		},
	);
	assert.equal(tracker.actionCount('extA', 1), 1);
	assert.deepEqual(badgeEvents, [{ extensionId: 'extA', tabId: 1, count: 1 }]);
	assert.equal(debugEvents[0].info.request.method, 'GET');
	assert.equal(debugEvents[0].info.request.initiator, 'https://page.test');
	assert.equal(debugEvents[0].info.request.documentId, 'doc1');

	// Invalid tab maps to TAB_ID_NONE (-1) and does not update badge.
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 3, rulesetId: 'rs1', type: 'block' },
		{ url: 'https://gone.test/x', tabId: 99, type: 'image' },
	);
	assert.equal(badgeEvents.length, 1);
	assert.equal(tracker.getMatchedRules('extA', -1).length, 1);

	// Main-frame navigation held in pending moves old rules to TAB_ID_NONE on commit.
	now += 1_000;
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 10, rulesetId: 'rs1', type: 'block' },
		{ url: 'https://next.test/', tabId: 1, type: 'main_frame' },
	);
	assert.equal(tracker.actionCount('extA', 1), 1);
	tracker.onMainFrameCommitted(1, ['extA']);
	assert.equal(tracker.actionCount('extA', 1), 1);
	assert.deepEqual(
		tracker.getMatchedRules('extA', 1).map((r) => r.rule.ruleId),
		[10],
	);
	assert.deepEqual(
		tracker.getMatchedRules('extA', -1).map((r) => r.rule.ruleId),
		[3, 1, 2],
	);

	// Held navigation without a known tab rewrites rule.tabId on commit.
	tracker.onRuleMatched(
		{ extensionId: 'extB', ruleId: 20, rulesetId: 'rs2', type: 'block' },
		{
			url: 'https://held.test/',
			tabId: -1,
			held: 'nav-1',
			type: 'main_frame',
		},
	);
	tracker.onMainFrameCommitted(2, ['extB'], { held: 'nav-1' });
	const extBRules = tracker.getMatchedRules('extB', 2);
	assert.equal(extBRules.length, 1);
	assert.equal(extBRules[0].tabId, 2);
	assert.equal(extBRules[0].rule.ruleId, 20);

	// incrementActionCount floors at 0 and skips unchanged badge updates.
	const badgeBefore = badgeEvents.length;
	tracker.incrementActionCount('extA', 1, -5);
	assert.equal(tracker.actionCount('extA', 1), 0);
	assert.equal(badgeEvents.length, badgeBefore + 1);
	tracker.incrementActionCount('extA', 1, -2);
	assert.equal(tracker.actionCount('extA', 1), 0);
	assert.equal(badgeEvents.length, badgeBefore + 1);

	// Advance past 5-minute lifespan: TAB_ID_NONE rules expire, active tab rules stay.
	now += 5 * 60 * 1000 + 1;
	assert.equal(tracker.getMatchedRules('extA', -1).length, 0);
	assert.equal(tracker.getMatchedRules('extA', 1).length, 1);

	// clearExtension drops only the named extension's data.
	tracker.clearExtension('extA');
	assert.equal(tracker.getMatchedRules('extA').length, 0);
	assert.equal(tracker.getMatchedRules('extB', 2).length, 1);
});
