import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDnrModules() {
	const outDir = join(
		tmpdir(),
		`stomp-dnr-index-err-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const indexOut = join(outDir, 'indexRule.mjs');
	const errorsOut = join(outDir, 'errors.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/extensions/dnr/indexRule.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: indexOut,
		}),
		esbuild.build({
			entryPoints: ['src/extensions/dnr/errors.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: errorsOut,
		}),
	]);
	const [indexRuleMod, errorsMod] = await Promise.all([
		import(pathToFileURL(indexOut).href),
		import(pathToFileURL(errorsOut).href),
	]);
	return {
		indexRuleMod,
		errorsMod,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('dnr errors parseErrorMessage and LIMIT_MESSAGES format Chrome-compatible strings (E1168)', async () => {
	const { errorsMod, cleanup } = await loadDnrModules();
	try {
		const { LIMIT_MESSAGES, parseErrorMessage } = errorsMod;
		assert.equal(
			parseErrorMessage('ERROR_INVALID_RULE_ID', 7),
			'Rule with id 7 has an invalid value for id key. This should be greater than or equal to 1.',
		);
		assert.equal(
			parseErrorMessage('ERROR_SCHEMA', 3, 'custom schema error'),
			'custom schema error',
		);
		assert.equal(
			parseErrorMessage('ERROR_SCHEMA', 3),
			'Rule with id 3 does not match the Rule type.',
		);
		assert.equal(
			LIMIT_MESSAGES.dynamicRuleCount,
			'Dynamic rule count exceeded.',
		);
		assert.equal(
			LIMIT_MESSAGES.invalidRulesetId('rs1'),
			'Invalid ruleset id: rs1.',
		);
		assert.equal(
			LIMIT_MESSAGES.tooManyParseFailures(5),
			'Too many rule parse failures; Reporting the first 5.',
		);
	} finally {
		cleanup();
	}
});

test('dnr indexRule validates rules, redirect actions, helpers, and error codes (E1168)', async () => {
	const { indexRuleMod, cleanup } = await loadDnrModules();
	try {
		const {
			METHOD_GET,
			METHOD_NON_HTTP,
			METHOD_OTHER_HTTP,
			METHOD_POST,
			escapeQueryParam,
			indexPriority,
			indexRule,
			isSafeAction,
			isValidHeaderName,
			isValidHeaderValue,
			methodBit,
		} = indexRuleMod;

		const ctx = {
			extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
		};
		const sessionCtx = { ...ctx, session: true };

		// Helpers
		assert.equal(methodBit(true, 'GET'), METHOD_GET);
		assert.equal(methodBit(true, 'post'), METHOD_POST);
		assert.equal(methodBit(true, 'PROPFIND'), METHOD_OTHER_HTTP);
		assert.equal(methodBit(false, 'GET'), METHOD_NON_HTTP);

		assert.equal(isSafeAction('block'), true);
		assert.equal(isSafeAction('allow'), true);
		assert.equal(isSafeAction('upgradeScheme'), true);
		assert.equal(isSafeAction('redirect'), false);
		assert.equal(isSafeAction('modifyHeaders'), false);

		assert.equal(isValidHeaderName('X-Test'), true);
		assert.equal(isValidHeaderName('Bad Name'), false);
		assert.equal(isValidHeaderValue('hello world'), true);
		assert.equal(isValidHeaderValue('bad\r\nvalue'), false);
		assert.equal(isValidHeaderValue('bad\0value'), false);

		assert.equal(escapeQueryParam('abc 123'), 'abc+123');
		assert.equal(escapeQueryParam('\ud800'), '%EF%BF%BD');

		assert.equal(typeof indexPriority(1, 'block'), 'number');
		assert.equal(
			indexPriority(0x20000000, 'block'),
			indexPriority(0x20000000, 'block') >>> 0,
		);

		// Valid rules
		const blockRes = indexRule(
			{
				id: 1,
				priority: 2,
				action: { type: 'block' },
				condition: { urlFilter: '||example.com^' },
			},
			ctx,
		);
		assert.equal(blockRes.ok, true);
		assert.equal(blockRes.rule.id, 1);

		const extRedirect = indexRule(
			{
				id: 2,
				action: {
					type: 'redirect',
					redirect: { extensionPath: '/blocked.html' },
				},
				condition: { urlFilter: 'ads.example' },
			},
			ctx,
		);
		assert.equal(extRedirect.ok, true);

		const sessionRule = indexRule(
			{
				id: 3,
				action: { type: 'block' },
				condition: { urlFilter: 'track.example', tabIds: [1, 2] },
			},
			sessionCtx,
		);
		assert.equal(sessionRule.ok, true);

		// Error codes
		assert.equal(indexRule(null, ctx).error, 'ERROR_SCHEMA');
		assert.equal(
			indexRule({ id: 0, action: { type: 'block' }, condition: {} }, ctx).error,
			'ERROR_INVALID_RULE_ID',
		);
		assert.equal(
			indexRule(
				{ id: 1, priority: 0, action: { type: 'block' }, condition: {} },
				ctx,
			).error,
			'ERROR_INVALID_RULE_PRIORITY',
		);
		assert.equal(
			indexRule(
				{
					id: 1,
					action: {
						type: 'redirect',
						redirect: { url: 'javascript:alert(1)' },
					},
					condition: {},
				},
				ctx,
			).error,
			'ERROR_JAVASCRIPT_REDIRECT',
		);
		assert.equal(
			indexRule(
				{
					id: 1,
					action: { type: 'block' },
					condition: { urlFilter: 'a', regexFilter: 'b' },
				},
				ctx,
			).error,
			'ERROR_MULTIPLE_FILTERS_SPECIFIED',
		);
		assert.equal(
			indexRule(
				{
					id: 1,
					action: { type: 'block' },
					condition: { urlFilter: 'a', tabIds: [1] },
				},
				ctx,
			).error,
			'ERROR_TAB_IDS_ON_NON_SESSION_RULE',
		);
	} finally {
		cleanup();
	}
});
