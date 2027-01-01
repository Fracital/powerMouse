import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadErrors() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { LIMIT_MESSAGES, parseErrorMessage } from './src/extensions/dnr/errors.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('parseErrorMessage formats Chrome rule errors and handles ERROR_SCHEMA detail', async () => {
	const { parseErrorMessage } = await loadErrors();

	assert.equal(
		parseErrorMessage('ERROR_DUPLICATE_IDS', 7),
		'Rule with id 7 does not have a unique ID.',
	);
	assert.equal(
		parseErrorMessage('ERROR_EMPTY_DOMAINS_LIST', 2),
		'Rule with id 2 cannot have an empty list as the value for domains key.',
	);
	assert.equal(
		parseErrorMessage('ERROR_EMPTY_URL_FILTER', 3),
		'Rule with id 3 cannot have an empty value for urlFilter key.',
	);
	assert.equal(
		parseErrorMessage('ERROR_NON_ASCII_REGEX_FILTER', 4),
		'Rule with id 4 cannot have non-ascii characters as part of "regexFilter" key.',
	);
	assert.equal(
		parseErrorMessage('ERROR_JAVASCRIPT_REDIRECT', 5),
		'Rule with id 5 specifies an incorrect value for the "action.redirect.url" key. Redirects to javascript urls are not supported.',
	);
	assert.equal(
		parseErrorMessage('ERROR_DOMAINS_AND_INITIATOR_DOMAINS_BOTH_SPECIFIED', 6),
		'Rule with id 6 cannot use deprecated field "domains". Use "initiatorDomains" instead.',
	);

	// ERROR_SCHEMA uses detail only when provided and non-empty.
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 8),
		'Rule with id 8 does not match the Rule type.',
	);
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 8, ''),
		'Rule with id 8 does not match the Rule type.',
	);
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 8, 'Missing action.type key.'),
		'Missing action.type key.',
	);

	// Non-ERROR_SCHEMA ignores detail.
	assert.equal(
		parseErrorMessage('ERROR_INVALID_RULE_ID', 0, 'ignored detail'),
		'Rule with id 0 has an invalid value for id key. This should be greater than or equal to 1.',
	);
});

test('LIMIT_MESSAGES exposes all 24 Chrome DNR limit strings and formatters', async () => {
	const { LIMIT_MESSAGES } = await loadErrors();
	const keys = Object.keys(LIMIT_MESSAGES);
	assert.equal(keys.length, 24);

	assert.equal(LIMIT_MESSAGES.dynamicRuleCount, 'Dynamic rule count exceeded.');
	assert.equal(
		LIMIT_MESSAGES.sessionRegexRuleCount,
		'Session rule count for regex rules exceeded.',
	);
	assert.equal(
		LIMIT_MESSAGES.invalidRulesetId('ads'),
		'Invalid ruleset id: ads.',
	);
	assert.equal(
		LIMIT_MESSAGES.ruleNotParsed('id 9', 'bad filter'),
		"Rule with id 9 couldn't be parsed. Parse error: bad filter.",
	);
	assert.equal(
		LIMIT_MESSAGES.tooManyParseFailures(10),
		'Too many rule parse failures; Reporting the first 10.',
	);
	assert.equal(
		LIMIT_MESSAGES.indexingRuleLimit('static_1'),
		'Ruleset with id static_1 exceeds the indexing rule limit and will be ignored.',
	);
	assert.equal(LIMIT_MESSAGES.listNotPassed, 'Rules file must contain a list.');
	assert.equal(
		LIMIT_MESSAGES.incrementWithoutBadge,
		'Cannot increment action count unless displaying action count as badge text.',
	);
});
