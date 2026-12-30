import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCompile() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					STATIC_RULESET_LIMIT,
					compileStatic,
					compileUpdate,
				} from './src/extensions/dnr/compile.ts';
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

const CTX = {
	path: 'rules/ruleset_1.json',
	rulesetId: 1,
	extensionId: 'a'.repeat(32),
	extensionOrigin: `chrome-extension://${'a'.repeat(32)}`,
};

function blockRule(id, urlFilter = '||example.com^') {
	return {
		id,
		priority: 1,
		action: { type: 'block' },
		condition: { urlFilter, resourceTypes: ['script'] },
	};
}

test('compileStatic compiles valid rules, emits schema warnings capped at 5, and handles non-array or duplicate IDs', async () => {
	const { compileStatic } = await loadCompile();

	const notArray = compileStatic({ bad: true }, CTX);
	assert.equal(notArray.ruleset, null);
	assert.match(notArray.error, /^ruleset_1\.json:/);

	const ok = compileStatic(
		[
			blockRule(1),
			{
				id: 2,
				priority: 1,
				action: { type: 'redirect', redirect: { url: 'https://b.test/' } },
				condition: { regexFilter: '^https://a\\.test/.*' },
			},
			// Schema failure becomes a warning, not a fatal error.
			{ id: 99, action: { type: 'block' } },
		],
		CTX,
	);
	assert.equal(ok.error, undefined);
	assert.equal(ok.ruleset.format, 1);
	assert.equal(ok.ruleset.ruleCount, 2);
	assert.equal(ok.ruleset.regexCount, 1);
	assert.equal(ok.ruleset.unsafeCount, 1);
	assert.equal(ok.warnings.length, 1);
	assert.match(ok.warnings[0], /^ruleset_1\.json:/);
	assert.match(ok.warnings[0], /id 99/);

	const dup = compileStatic([blockRule(5), blockRule(5, '||other.com^')], CTX);
	assert.equal(dup.ruleset, null);
	assert.match(dup.error, /Rule with id 5/);

	// More than 5 schema warnings are truncated to 5 plus summary warning.
	const manyBad = Array.from({ length: 7 }, (_, i) => ({ bad: i }));
	const capped = compileStatic(manyBad, CTX);
	assert.equal(capped.ruleset.ruleCount, 0);
	assert.equal(capped.warnings.length, 6);
	assert.match(capped.warnings[5], /ruleset_1\.json:/);
});

test('compileUpdate removes old rules, adds new ones, clones source, and enforces limits', async () => {
	const { compileUpdate } = await loadCompile();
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

	const initial = [blockRule(1), blockRule(2)];
	const updated = compileUpdate(
		initial,
		[2],
		[
			{
				id: 3,
				priority: 1,
				action: { type: 'redirect', redirect: { url: 'https://x.test/' } },
				condition: { regexFilter: '^https://y\\.test/' },
			},
		],
		limits,
		{ ...CTX, session: false },
	);
	assert.equal(updated.error, undefined);
	assert.equal(updated.ruleset.ruleCount, 2);
	assert.equal(updated.ruleset.regexCount, 1);
	assert.equal(updated.ruleset.unsafeCount, 1);
	assert.deepEqual(
		updated.source.map((r) => r.id),
		[1, 3],
	);
	// Returned source is cloned, not aliased to input.
	updated.source[0].priority = 99;
	assert.equal(initial[0].priority, 1);

	assert.equal(
		compileUpdate(initial, [], [blockRule(3)], limits, CTX).error,
		'too many rules',
	);
	assert.equal(
		compileUpdate(
			[],
			[],
			[
				{
					id: 1,
					action: { type: 'redirect', redirect: { url: 'https://a.test/' } },
					condition: { urlFilter: 'a' },
				},
				{
					id: 2,
					action: { type: 'redirect', redirect: { url: 'https://b.test/' } },
					condition: { urlFilter: 'b' },
				},
			],
			limits,
			CTX,
		).error,
		'too many unsafe',
	);
	assert.equal(
		compileUpdate(
			[],
			[],
			[
				{
					id: 1,
					action: { type: 'block' },
					condition: { regexFilter: 'a' },
				},
				{
					id: 2,
					action: { type: 'block' },
					condition: { regexFilter: 'b' },
				},
			],
			limits,
			CTX,
		).error,
		'too many regex',
	);

	const dupUpdate = compileUpdate(
		[blockRule(1)],
		[],
		[blockRule(1)],
		limits,
		CTX,
	);
	assert.match(dupUpdate.error, /Rule with id 1/);
});
