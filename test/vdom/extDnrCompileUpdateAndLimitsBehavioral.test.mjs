import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCompile() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compileStatic,
					compileUpdate,
				} from './src/extensions/dnr/compile.ts';
				export { LIMIT_MESSAGES } from './src/extensions/dnr/errors.ts';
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

test('compileStatic handles non-array error, duplicate ids, schema warning truncation, and ruleset counts', async () => {
	const { compileStatic, LIMIT_MESSAGES } = await loadCompile();

	const nonArr = compileStatic({ nope: true }, { path: 'rules/main.json' });
	assert.equal(nonArr.ruleset, null);
	assert.equal(nonArr.error, `main.json: ${LIMIT_MESSAGES.listNotPassed}`);

	const dup = compileStatic(
		[
			{ id: 1, action: { type: 'block' }, condition: { urlFilter: 'a.test' } },
			{ id: 1, action: { type: 'allow' }, condition: { urlFilter: 'b.test' } },
		],
		{ path: 'rules/dup.json' },
	);
	assert.equal(dup.ruleset, null);
	assert.equal(
		dup.error,
		'dup.json: Rule with id 1 does not have a unique ID.',
	);

	// 6 schema failures truncate to 5 warnings plus the tooManyParseFailures summary.
	const badList = [
		{ id: 10 },
		null,
		{ id: 12 },
		{ id: 13 },
		{ id: 14 },
		{ id: 15 },
		{
			id: 1,
			action: {
				type: 'redirect',
				redirect: { url: 'https://dest.test/' },
			},
			condition: { regexFilter: 'foo' },
		},
		{
			id: 2,
			action: { type: 'block' },
			condition: { urlFilter: 'bar.test' },
		},
	];
	const res = compileStatic(badList, { path: 'dir/static.json' });
	assert.ok(res.ruleset);
	assert.equal(res.ruleset.format, 1);
	assert.equal(res.ruleset.ruleCount, 2);
	assert.equal(res.ruleset.regexCount, 1);
	assert.equal(res.ruleset.unsafeCount, 1);
	assert.equal(res.warnings.length, 6);
	assert.equal(
		res.warnings[0].startsWith('static.json: Rule with id 10 '),
		true,
	);
	assert.equal(
		res.warnings[1].startsWith('static.json: Rule with index 2 '),
		true,
	);
	assert.equal(
		res.warnings[5],
		`static.json: ${LIMIT_MESSAGES.tooManyParseFailures(5)}`,
	);
});

test('compileUpdate removes before adding, enforces limits, rejects duplicates, and clones source', async () => {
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

	const current = [
		{ id: 1, action: { type: 'block' }, condition: { urlFilter: 'a.test' } },
	];
	const added = {
		id: 1,
		action: { type: 'redirect', redirect: { url: 'https://new.test/' } },
		condition: { regexFilter: 'abc' },
	};

	// Removing id 1 before adding id 1 succeeds.
	const replaced = compileUpdate(current, [1], [added], limits, {});
	assert.equal(replaced.error, undefined);
	assert.equal(replaced.ruleset?.ruleCount, 1);
	assert.equal(replaced.ruleset?.unsafeCount, 1);
	assert.equal(replaced.ruleset?.regexCount, 1);
	// source is a clone, independent of caller mutation.
	added.condition.regexFilter = 'mutated';
	assert.equal(replaced.source?.[0].condition.regexFilter, 'abc');

	// Keeping id 1 while adding id 1 fails with duplicate ID.
	const dup = compileUpdate(
		current,
		[],
		[{ id: 1, action: { type: 'allow' }, condition: { urlFilter: 'b.test' } }],
		limits,
		{},
	);
	assert.equal(dup.error, 'Rule with id 1 does not have a unique ID.');

	// Limit checks: total rules, unsafe count, regex count.
	assert.equal(
		compileUpdate(
			current,
			[],
			[
				{
					id: 2,
					action: { type: 'block' },
					condition: { urlFilter: 'b.test' },
				},
				{
					id: 3,
					action: { type: 'block' },
					condition: { urlFilter: 'c.test' },
				},
			],
			limits,
			{},
		).error,
		'too many rules',
	);
	assert.equal(
		compileUpdate(
			[
				{
					id: 1,
					action: { type: 'redirect', redirect: { url: 'https://1.test/' } },
					condition: { urlFilter: 'a.test' },
				},
			],
			[],
			[
				{
					id: 2,
					action: { type: 'redirect', redirect: { url: 'https://2.test/' } },
					condition: { urlFilter: 'b.test' },
				},
			],
			limits,
			{},
		).error,
		'too many unsafe',
	);
	assert.equal(
		compileUpdate(
			[
				{
					id: 1,
					action: { type: 'block' },
					condition: { regexFilter: 'one' },
				},
			],
			[],
			[
				{
					id: 2,
					action: { type: 'block' },
					condition: { regexFilter: 'two' },
				},
			],
			limits,
			{},
		).error,
		'too many regex',
	);
});
