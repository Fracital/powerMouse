import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compileStatic, compileUpdate } from './src/extensions/dnr/compile.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const makeRule = (id, condition = { urlFilter: 'example.com' }) => ({
	id,
	priority: 1,
	action: { type: 'block' },
	condition,
});

const LIMITS = {
	rules: 3,
	unsafe: 3,
	regex: 2,
	messages: {
		rules: 'rule limit exceeded',
		unsafe: 'unsafe limit exceeded',
		regex: 'regex limit exceeded',
	},
};

test('compileStatic validates rules, duplicate IDs, id 0, regexFilter, and non-array JSON', async () => {
	const { compileStatic } = await loadModule();
	const opts = { path: 'rules/main.json', rulesetId: 1 };

	const nonArray = compileStatic({ not: 'array' }, opts);
	assert.equal(nonArray.ruleset, null);
	assert.ok(nonArray.error);

	const ok = compileStatic(
		[
			makeRule(1, { urlFilter: '||a.example^' }),
			makeRule(2, { regexFilter: '^https://b\\.example/' }),
		],
		opts,
	);
	assert.ok(ok.ruleset);
	assert.equal(ok.ruleset.rules.length, 2);
	assert.deepEqual(ok.warnings, []);

	const dup = compileStatic([makeRule(1), makeRule(1)], opts);
	assert.equal(dup.ruleset, null);
	assert.match(dup.error ?? '', /unique ID/i);

	const zeroId = compileStatic([makeRule(0)], opts);
	assert.equal(zeroId.ruleset, null);
	assert.ok(zeroId.error);

	const badRegex = compileStatic(
		[makeRule(3, { regexFilter: '[unclosed' })],
		opts,
	);
	assert.equal(badRegex.ruleset, null);
	assert.ok(badRegex.error);

	const both = compileStatic(
		[makeRule(4, { urlFilter: 'a', regexFilter: 'b' })],
		opts,
	);
	assert.equal(both.ruleset, null);
	assert.ok(both.error);
});

test('compileUpdate handles add, replace, duplicate existing ID, missing removeRuleIds, and limits', async () => {
	const { compileUpdate } = await loadModule();
	const ctx = { session: false };

	const added = compileUpdate(
		[],
		[999],
		[makeRule(1), makeRule(2)],
		LIMITS,
		ctx,
	);
	assert.ok(added.ruleset);
	assert.equal(added.source.length, 2);

	const replaced = compileUpdate(
		added.source,
		[1],
		[makeRule(1, { urlFilter: 'new.example' })],
		LIMITS,
		ctx,
	);
	assert.ok(replaced.ruleset);
	assert.equal(replaced.source.length, 2);

	const dup = compileUpdate(
		added.source,
		undefined,
		[makeRule(1)],
		LIMITS,
		ctx,
	);
	assert.ok(dup.error);
	assert.match(dup.error, /1/);

	const overLimit = compileUpdate(
		added.source,
		undefined,
		[makeRule(3), makeRule(4)],
		LIMITS,
		ctx,
	);
	assert.equal(overLimit.error, 'rule limit exceeded');
});
