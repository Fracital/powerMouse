import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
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
	session: false,
};

const rule = (action, condition, extra = {}) => ({
	id: 7,
	priority: 1,
	action,
	condition,
	...extra,
});

test('indexRule rejects invalid condition combinations, non-ASCII filters, and non-session tabIds', () => {
	const cases = [
		[rule({ type: 'block' }, { urlFilter: '' }), 'ERROR_EMPTY_URL_FILTER'],
		[
			rule({ type: 'block' }, { urlFilter: 'caf\u00e9' }),
			'ERROR_NON_ASCII_URL_FILTER',
		],
		[
			rule({ type: 'block' }, { urlFilter: 'a', regexFilter: '^a$' }),
			'ERROR_MULTIPLE_FILTERS_SPECIFIED',
		],
		[
			rule(
				{ type: 'block' },
				{ domains: ['a.com'], initiatorDomains: ['b.com'] },
			),
			'ERROR_DOMAINS_AND_INITIATOR_DOMAINS_BOTH_SPECIFIED',
		],
		[
			rule({ type: 'block' }, { tabIds: [1] }),
			'ERROR_TAB_IDS_ON_NON_SESSION_RULE',
		],
		[
			rule({ type: 'allowAllRequests' }, { resourceTypes: ['script'] }),
			'ERROR_INVALID_ALLOW_ALL_REQUESTS_RESOURCE_TYPE',
		],
		[
			rule(
				{ type: 'block' },
				{ requestMethods: ['get'], excludedRequestMethods: ['get'] },
			),
			'ERROR_REQUEST_METHOD_DUPLICATED',
		],
		[
			rule(
				{ type: 'block' },
				{ resourceTypes: ['image'], excludedResourceTypes: ['image'] },
			),
			'ERROR_RESOURCE_TYPE_DUPLICATED',
		],
	];

	for (const [input, expected] of cases) {
		const res = mod.indexRule(input, baseCtx);
		assert.equal(res.ok, false, `expected failure for ${expected}`);
		assert.equal(res.error, expected);
	}

	// tabIds is allowed when session: true
	const sessionOk = mod.indexRule(rule({ type: 'block' }, { tabIds: [1] }), {
		...baseCtx,
		session: true,
	});
	assert.equal(sessionOk.ok, true);
});

test('indexRule rejects invalid redirect and modifyHeaders actions', () => {
	const cases = [
		[
			rule(
				{ type: 'redirect', redirect: { url: 'javascript:alert(1)' } },
				{ urlFilter: 'a.com' },
			),
			'ERROR_JAVASCRIPT_REDIRECT',
		],
		[
			rule(
				{ type: 'redirect', redirect: { regexSubstitution: 'https://x/' } },
				{ urlFilter: 'a.com' },
			),
			'ERROR_REGEX_SUBSTITUTION_WITHOUT_FILTER',
		],
		[
			rule(
				{
					type: 'redirect',
					redirect: {
						transform: {
							query: '?a=1',
							queryTransform: { removeParams: ['b'] },
						},
					},
				},
				{ urlFilter: 'a.com' },
			),
			'ERROR_QUERY_AND_TRANSFORM_BOTH_SPECIFIED',
		],
		[
			rule(
				{
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-not-appendable', operation: 'append', value: '1' },
					],
				},
				{ urlFilter: 'a.com' },
			),
			'ERROR_APPEND_INVALID_REQUEST_HEADER',
		],
		[
			rule(
				{
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-drop', operation: 'remove', value: 'no' },
					],
				},
				{ urlFilter: 'a.com' },
			),
			'ERROR_HEADER_VALUE_PRESENT',
		],
		[
			rule(
				{
					type: 'modifyHeaders',
					requestHeaders: [{ header: 'x-set', operation: 'set' }],
				},
				{ urlFilter: 'a.com' },
			),
			'ERROR_HEADER_VALUE_NOT_SPECIFIED',
		],
		[
			rule({ type: 'modifyHeaders' }, { urlFilter: 'a.com' }),
			'ERROR_NO_HEADERS_TO_MODIFY_SPECIFIED',
		],
	];

	for (const [input, expected] of cases) {
		const res = mod.indexRule(input, baseCtx);
		assert.equal(res.ok, false, `expected failure for ${expected}`);
		assert.equal(res.error, expected);
	}
});
