import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadErrors() {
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
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('parseErrorMessage handles ERROR_SCHEMA detail fallback and Chrome wording for representative ParseErrors', async () => {
	const { parseErrorMessage } = await loadErrors();

	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 7, 'Custom schema detail'),
		'Custom schema detail',
	);
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 7),
		'Rule with id 7 does not match the Rule type.',
	);
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 7, ''),
		'Rule with id 7 does not match the Rule type.',
	);
	assert.equal(
		parseErrorMessage('ERROR_DOMAINS_AND_INITIATOR_DOMAINS_BOTH_SPECIFIED', 12),
		'Rule with id 12 cannot use deprecated field "domains". Use "initiatorDomains" instead.',
	);
	assert.equal(
		parseErrorMessage(
			'ERROR_EXCLUDED_DOMAINS_AND_EXCLUDED_INITIATOR_DOMAINS_BOTH_SPECIFIED',
			13,
		),
		'Rule with id 13 cannot use deprecated field "excludedDomains". Use "excludedInitiatorDomains" instead.',
	);
	assert.equal(
		parseErrorMessage('ERROR_INVALID_TRANSFORM_SCHEME', 3),
		'Rule with id 3 specifies an incorrect value for the "action.redirect.transform.scheme" key. Allowed values are: [http, https, ftp, chrome-extension].',
	);
	assert.equal(
		parseErrorMessage('ERROR_JAVASCRIPT_REDIRECT', 4),
		'Rule with id 4 specifies an incorrect value for the "action.redirect.url" key. Redirects to javascript urls are not supported.',
	);
	assert.equal(
		parseErrorMessage('ERROR_TAB_IDS_ON_NON_SESSION_RULE', 5),
		'Rule with id 5 specifies a value for "tabIds" or "excludedTabIds" key. These are only supported for session-scoped rules.',
	);
	assert.equal(
		parseErrorMessage(
			'ERROR_RESPONSE_HEADER_RULE_CANNOT_MODIFY_REQUEST_HEADERS',
			9,
		),
		'Rule with id 9 which matches on response headers cannot modify request headers.',
	);
});

test('LIMIT_MESSAGES formats ruleset, parse failure, and limit strings cleanly', async () => {
	const { LIMIT_MESSAGES } = await loadErrors();

	assert.equal(
		LIMIT_MESSAGES.invalidRulesetId('rs_1'),
		'Invalid ruleset id: rs_1.',
	);
	assert.equal(
		LIMIT_MESSAGES.ruleNotParsed('id 4', 'bad filter'),
		"Rule with id 4 couldn't be parsed. Parse error: bad filter.",
	);
	assert.equal(
		LIMIT_MESSAGES.tooManyParseFailures(10),
		'Too many rule parse failures; Reporting the first 10.',
	);
	assert.equal(
		LIMIT_MESSAGES.indexingRuleLimit('static_main'),
		'Ruleset with id static_main exceeds the indexing rule limit and will be ignored.',
	);
	assert.equal(
		LIMIT_MESSAGES.incrementWithoutBadge,
		'Cannot increment action count unless displaying action count as badge text.',
	);
	assert.equal(
		LIMIT_MESSAGES.enabledRulesetsRuleCount,
		'The set of enabled rulesets exceeds the rule count limit.',
	);
	assert.equal(
		LIMIT_MESSAGES.dynamicUnsafeRuleCount,
		'Dynamic unsafe rule count exceeded.',
	);
	assert.equal(
		LIMIT_MESSAGES.sessionRegexRuleCount,
		'Session rule count for regex rules exceeded.',
	);
});
