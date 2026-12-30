import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}ext-dnr-tracker-compile-entry.mjs`;
const bundle = `${outDir}ext-dnr-tracker-compile.mjs`;

writeFileSync(
	entry,
	`export { ActionTracker } from ${JSON.stringify(`${root}src/extensions/dnr/tracker.ts`)};
export { compileStatic, compileUpdate, STATIC_RULESET_LIMIT } from ${JSON.stringify(`${root}src/extensions/dnr/compile.ts`)};
export { NON_ACTIVE_TAB_RULE_LIFESPAN_MS, TAB_ID_NONE } from ${JSON.stringify(`${root}src/extensions/dnr/types.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	ActionTracker,
	compileStatic,
	compileUpdate,
	STATIC_RULESET_LIMIT,
	NON_ACTIVE_TAB_RULE_LIFESPAN_MS,
	TAB_ID_NONE,
} = await import(pathToFileURL(bundle).href);

test('ActionTracker tracks main_frame commits, held matches, unknown tab transfer, trim, and badge counts', () => {
	let clock = 1000;
	const badges = [];
	const debugEvents = [];
	const tracker = new ActionTracker({
		now: () => clock,
		canRecord: (extId, tabId) => extId === 'extA' && tabId !== 99,
		debug: (extId, info) => debugEvents.push({ extId, info }),
		validTab: (tabId) => tabId !== 404,
		useBadge: (extId) => extId === 'extA',
		badge: (extId, tabId, count) => badges.push({ extId, tabId, count }),
	});

	// Main frame match held without known tab, then committed to tab 7
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 1, rulesetId: 'rs1', type: 'block' },
		{ url: 'https://example.com/', type: 'main_frame', held: 'nav-1' },
	);
	assert.equal(tracker.getMatchedRules('extA').length, 0);
	tracker.onMainFrameCommitted(7, ['extA'], { held: 'nav-1' });
	assert.equal(tracker.actionCount('extA', 7), 1);
	assert.equal(tracker.getMatchedRules('extA', 7).length, 1);
	assert.equal(tracker.getMatchedRules('extA', 7)[0].tabId, 7);
	assert.deepEqual(badges.at(-1), { extId: 'extA', tabId: 7, count: 1 });

	// Subresource match: allow is recorded but not counted
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 2, rulesetId: 'rs1', type: 'allow' },
		{ url: 'https://example.com/ok.js', type: 'script', tabId: 7 },
	);
	assert.equal(tracker.actionCount('extA', 7), 1);
	assert.equal(tracker.getMatchedRules('extA', 7).length, 2);

	// Request for invalid tab 404 is routed to TAB_ID_NONE
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 3, rulesetId: 'rs1', type: 'block' },
		{
			url: 'https://example.com/dead',
			type: 'xmlhttprequest',
			tabId: 404,
			initiator: 'https://example.com',
			documentId: 'doc-1',
		},
	);
	assert.equal(tracker.getMatchedRules('extA', TAB_ID_NONE).length, 1);
	assert.equal(debugEvents.at(-1).info.request.tabId, TAB_ID_NONE);
	assert.equal(debugEvents.at(-1).info.request.documentId, 'doc-1');

	// incrementActionCount clamps at 0
	tracker.incrementActionCount('extA', 7, 2);
	assert.equal(tracker.actionCount('extA', 7), 3);
	tracker.incrementActionCount('extA', 7, -10);
	assert.equal(tracker.actionCount('extA', 7), 0);

	// Tab removal moves recorded rules to TAB_ID_NONE and clears tab entry
	tracker.onTabRemoved(7);
	assert.equal(tracker.getMatchedRules('extA', 7).length, 0);
	assert.equal(tracker.getMatchedRules('extA', TAB_ID_NONE).length, 3);

	// Advance past lifespan; trim removes expired unknown-tab rules
	clock += NON_ACTIVE_TAB_RULE_LIFESPAN_MS + 1;
	assert.equal(tracker.getMatchedRules('extA', TAB_ID_NONE).length, 0);

	// clearExtension drops remaining state
	tracker.onRuleMatched(
		{ extensionId: 'extA', ruleId: 9, rulesetId: 'rs1', type: 'block' },
		{ url: 'https://example.com/x', type: 'image', tabId: 5 },
	);
	tracker.clearExtension('extA');
	assert.equal(tracker.getMatchedRules('extA').length, 0);
});

test('compileStatic validates JSON list, schema warnings, duplicate IDs, and valid rules', () => {
	assert.ok(STATIC_RULESET_LIMIT > 0);
	const badJson = compileStatic({}, { path: 'rules/r1.json' });
	assert.equal(badJson.ruleset, null);
	assert.ok(badJson.error?.startsWith('r1.json:'));

	const withSchemaWarn = compileStatic(
		[
			'not-an-object',
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
		],
		{ path: 'rules/main.json' },
	);
	assert.equal(withSchemaWarn.error, undefined);
	assert.equal(withSchemaWarn.ruleset?.ruleCount, 1);
	assert.equal(withSchemaWarn.warnings.length, 1);

	const dup = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'a.example' },
			},
			{
				id: 1,
				priority: 1,
				action: { type: 'allow' },
				condition: { urlFilter: 'b.example' },
			},
		],
		{ path: 'rules/dup.json' },
	);
	assert.equal(dup.ruleset, null);
	assert.ok(dup.error?.includes('unique ID'));
});

test('compileUpdate removes before adding, enforces limits, and catches duplicate IDs', () => {
	const limits = {
		rules: 2,
		unsafe: 1,
		regex: 1,
		messages: {
			rules: 'too many rules',
			unsafe: 'too many unsafe',
			regex: 'too many regex',
		},
	};
	const initial = [
		{
			id: 1,
			priority: 1,
			action: { type: 'block' },
			condition: { urlFilter: 'one.example' },
		},
		{
			id: 2,
			priority: 1,
			action: { type: 'block' },
			condition: { urlFilter: 'two.example' },
		},
	];

	const replaced = compileUpdate(
		initial,
		[1],
		[
			{
				id: 3,
				priority: 1,
				action: { type: 'allow' },
				condition: { urlFilter: 'three.example' },
			},
		],
		limits,
		{},
	);
	assert.equal(replaced.error, undefined);
	assert.equal(replaced.ruleset?.ruleCount, 2);
	assert.deepEqual(
		replaced.source?.map((r) => r.id),
		[2, 3],
	);

	const overLimit = compileUpdate(
		initial,
		[],
		[
			{
				id: 3,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'three.example' },
			},
		],
		limits,
		{},
	);
	assert.equal(overLimit.error, 'too many rules');

	const dupId = compileUpdate(
		initial,
		[1],
		[
			{
				id: 2,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'dup.example' },
			},
		],
		limits,
		{},
	);
	assert.ok(dupId.error?.includes('unique ID'));
});
