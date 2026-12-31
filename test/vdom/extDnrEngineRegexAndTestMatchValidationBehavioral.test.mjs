import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDnrEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compile, DnrEngine } from './src/extensions/dnr/index.ts';
				export { LIMIT_MESSAGES } from './src/extensions/dnr/errors.ts';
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

test('DnrEngine.isRegexSupported reports supported, syntaxError, and memoryLimitExceeded', async () => {
	const { DnrEngine } = await loadDnrEngine();
	const engine = new DnrEngine();

	assert.deepEqual(
		await engine.isRegexSupported({
			regex: '^https://example\\.test/[a-z]+$',
			isCaseSensitive: false,
			requireCapturing: false,
		}),
		{ isSupported: true },
	);

	assert.deepEqual(
		await engine.isRegexSupported({
			regex: '(unclosed',
		}),
		{ isSupported: false, reason: 'syntaxError' },
	);

	assert.deepEqual(
		await engine.isRegexSupported({
			regex: 'a{200}b{200}c{200}',
		}),
		{ isSupported: false, reason: 'memoryLimitExceeded' },
	);
});

test('DnrEngine.testMatchOutcome validates request fields, headers, unknown extension, and empty header lists', async () => {
	const { compile, DnrEngine, LIMIT_MESSAGES } = await loadDnrEngine();
	const engine = new DnrEngine();
	const compiled = compile(
		[
			{
				id: 'rs1',
				rules: [
					{
						id: 7,
						action: { type: 'block' },
						condition: {
							urlFilter: 'example.test',
							responseHeaders: [{ header: 'x-flag' }],
						},
					},
				],
			},
		],
		{ extensionId: 'ext-1' },
	);
	engine.install({ id: 'ext-1', staticRulesets: compiled.rulesets });

	await assert.rejects(
		engine.testMatchOutcome('ext-1', { url: 'not-a-url', type: 'script' }),
		{ message: LIMIT_MESSAGES.invalidTestUrl },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			initiator: 'bad-initiator',
			type: 'script',
		}),
		{ message: LIMIT_MESSAGES.invalidTestInitiator },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			tabId: -2,
			type: 'script',
		}),
		{ message: LIMIT_MESSAGES.invalidTestTabId },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			topUrl: 'bad-top',
			type: 'script',
		}),
		{ message: LIMIT_MESSAGES.invalidTestTopUrl },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			type: 'script',
			responseHeaders: { 'bad header': ['v'] },
		}),
		{ message: 'Invalid header name "bad header".' },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			type: 'script',
			responseHeaders: { 'x-ok': 'not-an-array' },
		}),
		{ message: 'Values for header "x-ok" must be specified as a list.' },
	);
	await assert.rejects(
		engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			type: 'script',
			responseHeaders: { 'x-ok': ['bad value'] },
		}),
		{ message: 'Invalid header value for header "x-ok".' },
	);

	// Unknown extension returns empty matchedRules.
	assert.deepEqual(
		await engine.testMatchOutcome('missing', {
			url: 'https://example.test/a.js',
			type: 'script',
		}),
		{ matchedRules: [] },
	);

	// Empty response header list counts as one empty value and matches responseHeaders rule.
	assert.deepEqual(
		await engine.testMatchOutcome('ext-1', {
			url: 'https://example.test/a.js',
			type: 'script',
			responseHeaders: { 'x-flag': [] },
		}),
		{ matchedRules: [{ ruleId: 7, rulesetId: 'rs1' }] },
	);
});
