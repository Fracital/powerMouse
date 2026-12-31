import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					LIMIT_MESSAGES,
					parseErrorMessage,
				} from './src/extensions/dnr/errors.ts';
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

test('parseErrorMessage formats schema detail fallback and rule-scoped messages', () => {
	assert.equal(
		mod.parseErrorMessage('ERROR_SCHEMA', 9, 'custom schema detail'),
		'custom schema detail',
	);
	assert.equal(
		mod.parseErrorMessage('ERROR_SCHEMA', 9),
		'Rule with id 9 does not match the Rule type.',
	);
	assert.ok(
		mod
			.parseErrorMessage('ERROR_INVALID_TRANSFORM_SCHEME', 4)
			.includes('[http, https, ftp, chrome-extension]'),
	);
	assert.ok(mod.parseErrorMessage('ERROR_REGEX_TOO_LARGE', 12).includes('2KB'));
	assert.ok(
		mod
			.parseErrorMessage('ERROR_TAB_IDS_ON_NON_SESSION_RULE', 3)
			.includes('session-scoped'),
	);
	assert.ok(
		mod
			.parseErrorMessage('ERROR_MATCHING_RESPONSE_HEADER_DUPLICATED', 7)
			.includes('response header'),
	);
});

test('LIMIT_MESSAGES formats parameterized ruleset and parse failure messages', () => {
	assert.equal(
		mod.LIMIT_MESSAGES.invalidRulesetId('rs_9'),
		'Invalid ruleset id: rs_9.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.ruleNotParsed('id 5', 'bad'),
		"Rule with id 5 couldn't be parsed. Parse error: bad.",
	);
	assert.equal(
		mod.LIMIT_MESSAGES.tooManyParseFailures(5),
		'Too many rule parse failures; Reporting the first 5.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.indexingRuleLimit('2'),
		'Ruleset with id 2 exceeds the indexing rule limit and will be ignored.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.listNotPassed,
		'Rules file must contain a list.',
	);
});
