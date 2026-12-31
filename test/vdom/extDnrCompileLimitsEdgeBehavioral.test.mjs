import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const ctx = {
	extensionId: 'a'.repeat(32),
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	extensionOrigin: `chrome-extension://${'a'.repeat(32)}`,
};

const baseRule = (id, overrides = {}) => ({
	id,
	priority: 1,
	action: { type: 'block' },
	condition: { urlFilter: `example${id}.com` },
	...overrides,
});

test('compileStatic handles non-array input, caps schema warnings at 5, and rejects duplicate/invalid rules', () => {
	const notArr = mod.compileStatic(
		{ not: 'an array' },
		{ ...ctx, path: 'rules/r1.json' },
	);
	assert.equal(notArr.ruleset, null);
	assert.match(notArr.error, /^r1\.json:/);

	// 7 schema-invalid rules -> 5 warnings + 1 summary warning
	const badMany = Array.from({ length: 7 }, (_, i) => ({
		id: i + 1,
		action: { type: 'block' },
	}));
	const warned = mod.compileStatic(badMany, {
		...ctx,
		path: 'rules/many.json',
	});
	assert.ok(warned.ruleset);
	assert.equal(warned.warnings.length, 6);
	assert.match(warned.warnings[5], /^many\.json:/);

	const dup = mod.compileStatic([baseRule(10), baseRule(10)], {
		...ctx,
		path: 'rules/dup.json',
	});
	assert.equal(dup.ruleset, null);
	assert.match(dup.error, /unique ID/i);

	const badRegex = mod.compileStatic(
		[baseRule(1, { condition: { regexFilter: '[unclosed' } })],
		{ ...ctx, path: 'rules/re.json' },
	);
	assert.equal(badRegex.ruleset, null);
	assert.ok(badRegex.error);
});

test('compileUpdate enforces rules, unsafe, and regex limits and applies removals before additions', () => {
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

	const tooMany = mod.compileUpdate(
		[baseRule(1), baseRule(2)],
		[],
		[baseRule(3)],
		limits,
		ctx,
	);
	assert.equal(tooMany.error, 'too many rules');

	const redirectRule = (id) =>
		baseRule(id, {
			action: { type: 'redirect', redirect: { url: 'https://b.test/' } },
		});
	const tooUnsafe = mod.compileUpdate(
		[redirectRule(1)],
		[],
		[redirectRule(2)],
		limits,
		ctx,
	);
	assert.equal(tooUnsafe.error, 'too many unsafe');

	const regexRule = (id) =>
		baseRule(id, { condition: { regexFilter: `^a${id}$` } });
	const tooRegex = mod.compileUpdate(
		[regexRule(1)],
		[],
		[regexRule(2)],
		limits,
		ctx,
	);
	assert.equal(tooRegex.error, 'too many regex');

	const replaced = mod.compileUpdate(
		[regexRule(1), baseRule(2)],
		[1],
		[regexRule(3)],
		limits,
		ctx,
	);
	assert.equal(replaced.error, undefined);
	assert.deepEqual(
		replaced.source.map((r) => r.id),
		[2, 3],
	);
});
