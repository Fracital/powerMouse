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

test('ActionTracker trims expired unknown-tab rules, filters minTimeStamp, and clamps actionCount at zero', () => {
	let nowMs = 10_000;
	const badges = [];
	const tracker = new mod.ActionTracker({
		now: () => nowMs,
		canRecord: () => true,
		badge: (extId, tabId, count) => badges.push([extId, tabId, count]),
	});

	// Unknown-tab rule at t=10_000
	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 1,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://old.test/', type: 'script', tabId: -1 },
	);
	// Active-tab rule at t=10_000 and another at t=20_000
	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 2,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://t1.test/', type: 'script', tabId: 3 },
	);
	nowMs = 20_000;
	tracker.onRuleMatched(
		{
			extensionId: 'e1',
			ruleId: 3,
			rulesetId: 'rs1',
			type: 'block',
			priority: 1,
		},
		{ url: 'https://t2.test/', type: 'script', tabId: 3 },
	);

	// minTimeStamp filters out earlier matches
	assert.deepEqual(
		tracker.getMatchedRules('e1', undefined, 20_000).map((r) => r.rule.ruleId),
		[3],
	);

	// Advance past 5-minute lifespan: unknown-tab rule trimmed, active-tab rules kept
	nowMs = 10_000 + 5 * 60 * 1000;
	assert.deepEqual(tracker.getMatchedRules('e1', -1, 0), []);
	assert.deepEqual(
		tracker.getMatchedRules('e1', 3, 0).map((r) => r.rule.ruleId),
		[2, 3],
	);

	// Clamping actionCount at 0 skips badge notification when value does not change
	assert.equal(tracker.actionCount('e1', 99), 0);
	assert.equal(tracker.actionCount('e1', 3), 2);
	badges.length = 0;
	tracker.incrementActionCount('e1', 3, -10);
	assert.equal(tracker.actionCount('e1', 3), 0);
	assert.deepEqual(badges, [['e1', 3, 0]]);
	tracker.incrementActionCount('e1', 3, -5);
	assert.deepEqual(badges, [['e1', 3, 0]]);
});
