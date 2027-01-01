import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadTracker() {
	const result = await esbuild.build({
		entryPoints: ['src/extensions/dnr/tracker.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { ActionTracker } = await loadTracker();

describe('extensions/dnr ActionTracker', () => {
	test('tracks actionCount per tab, ignores allow rules, and clears on onTabRemoved and clearExtension', () => {
		const tracker = new ActionTracker({
			canRecord: () => true,
			now: () => 1000,
		});
		const ext = 'ext-a';
		const block = (ruleId) => ({
			type: 'block',
			extensionId: ext,
			rulesetId: 'r1',
			ruleId,
			priority: 1,
			rank: 1,
		});
		const allow = {
			type: 'allow',
			extensionId: ext,
			rulesetId: 'r1',
			ruleId: 99,
			priority: 2,
			rank: 1,
		};

		tracker.onRuleMatched(block(1), {
			url: 'https://a.example/1',
			type: 'script',
			tabId: 1,
		});
		tracker.onRuleMatched(block(2), {
			url: 'https://a.example/2',
			type: 'image',
			tabId: 1,
		});
		tracker.onRuleMatched(allow, {
			url: 'https://a.example/3',
			type: 'script',
			tabId: 1,
		});
		tracker.onRuleMatched(block(3), {
			url: 'https://b.example/1',
			type: 'script',
			tabId: 2,
		});

		assert.equal(tracker.actionCount(ext, 1), 2);
		assert.equal(tracker.actionCount(ext, 2), 1);

		tracker.onTabRemoved(1);
		assert.equal(tracker.actionCount(ext, 1), 0);
		assert.equal(tracker.actionCount(ext, 2), 1);

		tracker.clearExtension(ext);
		assert.equal(tracker.actionCount(ext, 2), 0);
	});
});
