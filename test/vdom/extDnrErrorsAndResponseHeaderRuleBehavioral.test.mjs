import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseErrorMessage, LIMIT_MESSAGES } from './src/extensions/dnr/errors.ts';
				export { indexRule } from './src/extensions/dnr/indexRule.ts';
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
const baseCtx = {
	extensionId: 'a'.repeat(32),
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	extensionOrigin: `chrome-extension://${'a'.repeat(32)}`,
	session: true,
};

test('parseErrorMessage and LIMIT_MESSAGES format Chrome-compatible DNR messages', () => {
	assert.equal(
		mod.parseErrorMessage('ERROR_SCHEMA', 3, 'Missing key'),
		'Missing key',
	);
	assert.equal(
		mod.parseErrorMessage('ERROR_SCHEMA', 3),
		'Rule with id 3 does not match the Rule type.',
	);
	assert.equal(
		mod.parseErrorMessage('ERROR_INVALID_RULE_ID', 0),
		'Rule with id 0 has an invalid value for id key. This should be greater than or equal to 1.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.invalidRulesetId('bad'),
		'Invalid ruleset id: bad.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.tooManyParseFailures(5),
		'Too many rule parse failures; Reporting the first 5.',
	);
	assert.equal(
		mod.LIMIT_MESSAGES.indexingRuleLimit('r2'),
		'Ruleset with id r2 exceeds the indexing rule limit and will be ignored.',
	);
});

test('indexRule validates response header matching conditions and duplicated tabIds', () => {
	const cases = [
		[
			{
				id: 1,
				action: { type: 'block' },
				condition: { responseHeaders: [] },
			},
			'ERROR_EMPTY_RESPONSE_HEADER_MATCHING_LIST',
		],
		[
			{
				id: 2,
				action: { type: 'block' },
				condition: { excludedResponseHeaders: [] },
			},
			'ERROR_EMPTY_EXCLUDED_RESPONSE_HEADER_MATCHING_LIST',
		],
		[
			{
				id: 3,
				action: { type: 'block' },
				condition: {
					responseHeaders: [{ header: 'x-a' }],
					excludedResponseHeaders: [{ header: 'X-A' }],
				},
			},
			'ERROR_MATCHING_RESPONSE_HEADER_DUPLICATED',
		],
		[
			{
				id: 4,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [{ header: 'x-req', operation: 'set', value: '1' }],
				},
				condition: {
					responseHeaders: [{ header: 'content-type' }],
				},
			},
			'ERROR_RESPONSE_HEADER_RULE_CANNOT_MODIFY_REQUEST_HEADERS',
		],
		[
			{
				id: 5,
				action: { type: 'block' },
				condition: { tabIds: [1], excludedTabIds: [1] },
			},
			'ERROR_TAB_ID_DUPLICATED',
		],
	];

	for (const [rule, expected] of cases) {
		const res = mod.indexRule(rule, baseCtx);
		assert.equal(res.ok, false, `expected ${expected}`);
		assert.equal(res.error, expected);
	}
});
