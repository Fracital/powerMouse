import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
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

test('DnrEngine getMatchedRules enforces validTab, feedback/activeTab permission, and quota', async () => {
	const extNoPerm = 'a'.repeat(32);
	const extFeedback = 'b'.repeat(32);
	let nowMs = 1_000_000;
	const engine = new mod.DnrEngine({
		now: () => nowMs,
		validTab: (tabId) => tabId === 5,
		activeTabGranted: (extId, tabId) => extId === extNoPerm && tabId === 5,
	});
	engine.install({
		id: extNoPerm,
		staticRulesets: [],
		permissions: { declarativeNetRequest: true, activeTab: true },
	});
	engine.install({
		id: extFeedback,
		staticRulesets: [],
		permissions: {
			declarativeNetRequest: true,
			declarativeNetRequestFeedback: true,
		},
	});

	await assert.rejects(
		() => engine.getMatchedRules(extFeedback, { tabId: 99 }),
		/No tab with id: 99\./,
	);
	await assert.rejects(
		() => engine.getMatchedRules(extNoPerm, {}),
		/declarativeNetRequestFeedback permission/,
	);
	// activeTab granted for tab 5 allows lookup
	assert.deepEqual(await engine.getMatchedRules(extNoPerm, { tabId: 5 }), {
		rulesMatchedInfo: [],
	});

	// 20 non-gesture calls hit quota; 21st rejects, userGesture=true bypasses
	for (let i = 0; i < 20; i++) {
		await engine.getMatchedRules(extFeedback, {}, false);
	}
	await assert.rejects(
		() => engine.getMatchedRules(extFeedback, {}, false),
		/MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL/,
	);
	assert.deepEqual(await engine.getMatchedRules(extFeedback, {}, true), {
		rulesMatchedInfo: [],
	});

	// advancing past the 10-minute window resets quota
	nowMs += 10 * 60 * 1000 + 1;
	assert.deepEqual(await engine.getMatchedRules(extFeedback, {}, false), {
		rulesMatchedInfo: [],
	});
});

test('DnrEngine setExtensionActionOptions gates tabUpdate on badge mode and validTab', async () => {
	const extId = 'c'.repeat(32);
	const saved = [];
	const engine = new mod.DnrEngine({
		validTab: (tabId) => tabId === 1,
		persist: (_id, state) => saved.push(state.useActionCountAsBadgeText),
	});
	engine.install({
		id: extId,
		staticRulesets: [],
		permissions: { declarativeNetRequest: true },
	});

	await assert.rejects(
		() =>
			engine.setExtensionActionOptions(extId, {
				tabUpdate: { tabId: 1, increment: 1 },
			}),
		/Cannot increment action count unless displaying action count as badge text\./,
	);
	await engine.setExtensionActionOptions(extId, {
		displayActionCountAsBadgeText: true,
	});
	assert.deepEqual(saved, [true]);

	await assert.rejects(
		() =>
			engine.setExtensionActionOptions(extId, {
				tabUpdate: { tabId: 9, increment: 1 },
			}),
		/No tab with id: 9\./,
	);
	await engine.setExtensionActionOptions(extId, {
		tabUpdate: { tabId: 1, increment: 2 },
	});
});
