import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCompile() {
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
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

const ctx = {
	extensionId: 'abcdefghijklmnopabcdefghijklmnop',
	resources: new Set(['blocked.html']),
};

test('compileStatic rejects non-array, duplicate rule IDs, javascript: redirects, and invalid RE2 regexFilter', async () => {
	const { compileStatic } = await loadCompile();

	const notArr = compileStatic({}, { ...ctx, path: 'rules.json' });
	assert.equal(notArr.ruleset, null);
	assert.ok(notArr.error);

	const dup = compileStatic(
		[
			{ id: 1, action: { type: 'block' }, condition: { urlFilter: 'a.test' } },
			{ id: 1, action: { type: 'allow' }, condition: { urlFilter: 'b.test' } },
		],
		{ ...ctx, path: 'rules.json' },
	);
	assert.equal(dup.ruleset, null);
	assert.match(dup.error ?? '', /duplicate|unique/i);

	const jsRedirect = compileStatic(
		[
			{
				id: 2,
				action: { type: 'redirect', redirect: { url: 'javascript:alert(1)' } },
				condition: { urlFilter: 'a.test' },
			},
		],
		{ ...ctx, path: 'rules.json' },
	);
	assert.equal(jsRedirect.ruleset, null);
	assert.match(jsRedirect.error ?? '', /redirect|url/i);

	const badRe2 = compileStatic(
		[
			{
				id: 3,
				action: { type: 'block' },
				condition: { regexFilter: '(a)\\1' },
			},
		],
		{ ...ctx, path: 'rules.json' },
	);
	assert.equal(badRe2.ruleset, null);
	assert.match(badRe2.error ?? '', /regex|re2|invalid/i);
});

test('compileUpdate allows remove-and-readd of the same ID and rejects duplicate ID without removal', async () => {
	const { compileUpdate } = await loadCompile();
	const limits = {
		rules: 5000,
		unsafe: 5000,
		regex: 1000,
		messages: { rules: 'rules', unsafe: 'unsafe', regex: 'regex' },
	};
	const existing = [
		{ id: 10, action: { type: 'block' }, condition: { urlFilter: 'old.test' } },
	];
	const replacement = [
		{ id: 10, action: { type: 'allow' }, condition: { urlFilter: 'new.test' } },
	];

	const dupErr = compileUpdate(existing, undefined, replacement, limits, ctx);
	assert.match(dupErr.error ?? '', /duplicate|unique/i);

	const ok = compileUpdate(existing, [10], replacement, limits, ctx);
	assert.equal(ok.error, undefined);
	assert.equal(ok.source?.length, 1);
	assert.equal(ok.source?.[0].action.type, 'allow');
});
