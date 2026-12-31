import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadIndexRule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					indexPriority,
					indexRule,
					isBeforeRequestRule,
					isSafeAction,
					methodBit,
					METHOD_GET,
					METHOD_NON_HTTP,
					METHOD_OTHER_HTTP,
					METHOD_POST,
					ACTION_RANK,
				} from './src/extensions/dnr/indexRule.ts';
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

const baseRule = (condition, action = { type: 'block' }, id = 1) => ({
	id,
	priority: 1,
	action,
	condition,
});

test('indexRule rejects conflicting domain lists, non-ASCII domains, duplicate tabIds, and empty header lists', async () => {
	const { indexRule } = await loadIndexRule();

	assert.deepEqual(
		indexRule(
			baseRule({ domains: ['a.test'], initiatorDomains: ['b.test'] }),
			{},
		),
		{
			ok: false,
			error: 'ERROR_DOMAINS_AND_INITIATOR_DOMAINS_BOTH_SPECIFIED',
		},
	);

	assert.deepEqual(
		indexRule(
			baseRule({
				excludedDomains: ['a.test'],
				excludedInitiatorDomains: ['b.test'],
			}),
			{},
		),
		{
			ok: false,
			error:
				'ERROR_EXCLUDED_DOMAINS_AND_EXCLUDED_INITIATOR_DOMAINS_BOTH_SPECIFIED',
		},
	);

	const nonAsciiCases = [
		['domains', 'ERROR_NON_ASCII_DOMAIN'],
		['initiatorDomains', 'ERROR_NON_ASCII_INITIATOR_DOMAIN'],
		['excludedDomains', 'ERROR_NON_ASCII_EXCLUDED_DOMAIN'],
		['excludedInitiatorDomains', 'ERROR_NON_ASCII_EXCLUDED_INITIATOR_DOMAIN'],
		['requestDomains', 'ERROR_NON_ASCII_REQUEST_DOMAIN'],
		['excludedRequestDomains', 'ERROR_NON_ASCII_EXCLUDED_REQUEST_DOMAIN'],
		['topDomains', 'ERROR_NON_ASCII_TOP_DOMAIN'],
		['excludedTopDomains', 'ERROR_NON_ASCII_EXCLUDED_TOP_DOMAIN'],
	];
	for (const [field, expectedError] of nonAsciiCases) {
		assert.deepEqual(
			indexRule(baseRule({ [field]: ['caf\u00e9.test'] }), {}),
			{ ok: false, error: expectedError },
			`expected ${expectedError} for ${field}`,
		);
	}

	assert.deepEqual(
		indexRule(baseRule({ tabIds: [2, 1], excludedTabIds: [1, 3] }), {}),
		{ ok: false, error: 'ERROR_TAB_IDS_ON_NON_SESSION_RULE' },
	);

	assert.deepEqual(
		indexRule(baseRule({ tabIds: [2, 1], excludedTabIds: [1, 3] }), {
			session: true,
		}),
		{ ok: false, error: 'ERROR_TAB_ID_DUPLICATED' },
	);

	// Non-overlapping tabIds are deduplicated, sorted, and drop excludedTabIds.
	const tabRes = indexRule(
		baseRule({ tabIds: [5, 2, 5], excludedTabIds: [9] }),
		{ session: true },
	);
	assert.equal(tabRes.ok, true);
	assert.deepEqual(tabRes.rule.tabIds, [2, 5]);
	assert.equal(tabRes.rule.excludedTabIds, undefined);

	assert.deepEqual(indexRule(baseRule({ responseHeaders: [] }), {}), {
		ok: false,
		error: 'ERROR_EMPTY_RESPONSE_HEADER_MATCHING_LIST',
	});
	assert.deepEqual(indexRule(baseRule({ excludedResponseHeaders: [] }), {}), {
		ok: false,
		error: 'ERROR_EMPTY_EXCLUDED_RESPONSE_HEADER_MATCHING_LIST',
	});
});

test('indexRule guards ||*xyz urlFilter and modifyHeaders rules, and helpers handle methodBit, isSafeAction, and indexPriority', async () => {
	const {
		ACTION_RANK,
		indexPriority,
		indexRule,
		isBeforeRequestRule,
		isSafeAction,
		methodBit,
		METHOD_GET,
		METHOD_NON_HTTP,
		METHOD_OTHER_HTTP,
		METHOD_POST,
	} = await loadIndexRule();

	assert.deepEqual(indexRule(baseRule({ urlFilter: '||*ads' }), {}), {
		ok: false,
		error: 'ERROR_INVALID_URL_FILTER',
	});

	assert.deepEqual(
		indexRule(baseRule({ urlFilter: 'a.test' }, { type: 'modifyHeaders' }), {}),
		{ ok: false, error: 'ERROR_NO_HEADERS_TO_MODIFY_SPECIFIED' },
	);

	assert.deepEqual(
		indexRule(
			baseRule(
				{ responseHeaders: [{ header: 'x-test' }] },
				{
					type: 'modifyHeaders',
					requestHeaders: [{ header: 'x-req', operation: 'set', value: '1' }],
				},
			),
			{},
		),
		{
			ok: false,
			error: 'ERROR_RESPONSE_HEADER_RULE_CANNOT_MODIFY_REQUEST_HEADERS',
		},
	);

	const before = indexRule(baseRule({ urlFilter: 'ok.test' }), {});
	assert.equal(before.ok, true);
	assert.equal(isBeforeRequestRule(before.rule), true);

	const after = indexRule(
		baseRule({ responseHeaders: [{ header: 'x-ok' }] }),
		{},
	);
	assert.equal(after.ok, true);
	assert.equal(isBeforeRequestRule(after.rule), false);

	assert.equal(methodBit(false, 'GET'), METHOD_NON_HTTP);
	assert.equal(methodBit(true, undefined), METHOD_GET);
	assert.equal(methodBit(true, 'POST'), METHOD_POST);
	assert.equal(methodBit(true, 'other'), METHOD_OTHER_HTTP);
	assert.equal(methodBit(true, 'PROPFIND'), METHOD_OTHER_HTTP);

	assert.equal(isSafeAction('block'), true);
	assert.equal(isSafeAction('allow'), true);
	assert.equal(isSafeAction('allowAllRequests'), true);
	assert.equal(isSafeAction('upgradeScheme'), true);
	assert.equal(isSafeAction('redirect'), false);
	assert.equal(isSafeAction('modifyHeaders'), false);

	// 2^24 wraps to 0 on 32-bit shift, leaving only ACTION_RANK.
	assert.equal(indexPriority(1 << 24, 'allow'), ACTION_RANK.allow);
	assert.equal(indexPriority(3, 'block'), ((3 << 8) | ACTION_RANK.block) >>> 0);
});
