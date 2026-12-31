import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compileUpdate } from './src/extensions/dnr/compile.ts';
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
const CTX = { extensionBase: `chrome-extension://${'a'.repeat(32)}/` };
const LIMITS = {
	rules: 2,
	unsafe: 1,
	regex: 1,
	messages: {
		rules: 'ERR_RULES',
		unsafe: 'ERR_UNSAFE',
		regex: 'ERR_REGEX',
	},
};

function blockRule(id) {
	return {
		id,
		priority: 1,
		action: { type: 'block' },
		condition: { urlFilter: `||r${id}.test^` },
	};
}

test('compileUpdate removes before adding, clones source, and rejects duplicates', () => {
	const current = [blockRule(1), blockRule(2)];
	const replacement = blockRule(1);
	const replaced = mod.compileUpdate(current, [1], [replacement], LIMITS, CTX);
	assert.equal(replaced.error, undefined);
	assert.equal(replaced.ruleset.ruleCount, 2);

	// Mutating the input rule does not affect returned source.
	replacement.priority = 99;
	assert.equal(replaced.source[1].priority, 1);

	const dup = mod.compileUpdate(
		[blockRule(1)],
		[],
		[blockRule(1)],
		LIMITS,
		CTX,
	);
	assert.ok(dup.error?.includes('1'));
});

test('compileUpdate enforces rules, unsafe, and regex limits', () => {
	const tooMany = mod.compileUpdate(
		[blockRule(1), blockRule(2)],
		[],
		[blockRule(3)],
		LIMITS,
		CTX,
	);
	assert.equal(tooMany.error, 'ERR_RULES');

	const redirect = (id) => ({
		id,
		priority: 1,
		action: { type: 'redirect', redirect: { url: 'https://x.test/' } },
		condition: { urlFilter: `||u${id}.test^` },
	});
	const tooUnsafe = mod.compileUpdate(
		[redirect(1)],
		[],
		[redirect(2)],
		LIMITS,
		CTX,
	);
	assert.equal(tooUnsafe.error, 'ERR_UNSAFE');

	const regexRule = (id) => ({
		id,
		priority: 1,
		action: { type: 'block' },
		condition: { regexFilter: `^https://r${id}\\.test/` },
	});
	const tooRegex = mod.compileUpdate(
		[regexRule(1)],
		[],
		[regexRule(2)],
		LIMITS,
		CTX,
	);
	assert.equal(tooRegex.error, 'ERR_REGEX');
});
