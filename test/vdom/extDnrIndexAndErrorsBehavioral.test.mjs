import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}ext-dnr-index-errors-entry.mjs`;
const bundle = `${outDir}ext-dnr-index-errors.mjs`;

writeFileSync(
	entry,
	`export { compile, match, applyRequestHeaders, applyResponseHeaders } from ${JSON.stringify(`${root}src/extensions/dnr/index.ts`)};
export { parseErrorMessage, LIMIT_MESSAGES } from ${JSON.stringify(`${root}src/extensions/dnr/errors.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	compile,
	match,
	applyRequestHeaders,
	applyResponseHeaders,
	parseErrorMessage,
	LIMIT_MESSAGES,
} = await import(pathToFileURL(bundle).href);

test('dnr compile/match runs static, dynamic, session, and responseHeaders rules', () => {
	const compiled = compile(
		[
			{
				id: 'base',
				rules: [
					{
						id: 1,
						priority: 1,
						action: { type: 'block' },
						condition: { urlFilter: '||ads.example/' },
					},
					{
						id: 2,
						priority: 2,
						action: { type: 'allow' },
						condition: { urlFilter: '||ads.example/ok.js' },
					},
					{
						id: 3,
						priority: 1,
						action: { type: 'upgradeScheme' },
						condition: {
							urlFilter: '||plain.example/',
							resourceTypes: ['main_frame'],
						},
					},
				],
			},
		],
		{
			extensionId: 'ext-demo',
			dynamic: [
				{
					id: 10,
					priority: 1,
					action: {
						type: 'modifyHeaders',
						requestHeaders: [
							{ header: 'X-Demo', operation: 'set', value: '1' },
						],
					},
					condition: { urlFilter: '||api.example/' },
				},
			],
			session: [
				{
					id: 20,
					priority: 5,
					action: { type: 'block' },
					condition: {
						urlFilter: '||resp.example/',
						responseHeaders: [{ header: 'x-block', values: ['yes'] }],
					},
				},
			],
		},
	);

	assert.equal(compiled.error, undefined);
	assert.equal(
		match({ url: 'https://ads.example/a.js', type: 'script' }, compiled)[0]
			?.type,
		'block',
	);
	assert.equal(
		match({ url: 'https://ads.example/ok.js', type: 'script' }, compiled)[0]
			?.type,
		'allow',
	);
	assert.equal(
		match({ url: 'http://plain.example/page', type: 'main_frame' }, compiled)[0]
			?.type,
		'upgradeScheme',
	);
	assert.equal(
		match(
			{ url: 'https://api.example/v1', type: 'xmlhttprequest' },
			compiled,
		)[0]?.type,
		'modifyHeaders',
	);
	assert.equal(
		match(
			{
				url: 'https://resp.example/x',
				type: 'xmlhttprequest',
				responseHeaders: [['x-block', 'yes']],
			},
			compiled,
		)[0]?.type,
		'block',
	);
	assert.equal(
		match(
			{
				url: 'https://resp.example/x',
				type: 'xmlhttprequest',
				responseHeaders: [['x-block', 'no']],
			},
			compiled,
		).length,
		0,
	);
});

test('dnr applyRequestHeaders and applyResponseHeaders apply set, append, and remove', () => {
	const reqHeaders = new Headers([
		['accept', 'text/plain'],
		['x-drop', 'gone'],
	]);
	const reqOut = applyRequestHeaders(reqHeaders, [
		{
			extensionId: 'ext-1',
			ruleId: 1,
			rulesetId: 'rs1',
			priority: 1,
			type: 'modifyHeaders',
			requestHeaders: [
				{ header: 'x-add', operation: 'set', value: 'yes' },
				{ header: 'accept', operation: 'append', value: 'application/json' },
				{ header: 'x-drop', operation: 'remove' },
			],
		},
	]);
	assert.equal(reqOut.applied.length, 1);
	assert.equal(reqHeaders.get('x-add'), 'yes');
	assert.equal(reqHeaders.get('x-drop'), null);
	assert.ok(reqHeaders.get('accept')?.includes('application/json'));

	const resOut = applyResponseHeaders(
		[['X-Old', '1']],
		[
			{
				extensionId: 'ext-1',
				ruleId: 2,
				rulesetId: 'rs1',
				priority: 1,
				type: 'modifyHeaders',
				responseHeaders: [
					{ header: 'x-old', operation: 'remove' },
					{ header: 'x-new', operation: 'set', value: '2' },
				],
			},
		],
	);
	assert.equal(resOut.applied.length, 1);
	const resMap = Object.fromEntries(
		(resOut.lines ?? []).map(([k, v]) => [k.toLowerCase(), v]),
	);
	assert.equal(resMap['x-old'], undefined);
	assert.equal(resMap['x-new'], '2');
});

test('dnr errors parseErrorMessage and LIMIT_MESSAGES format Chrome-compatible text', () => {
	assert.equal(
		parseErrorMessage('ERROR_INVALID_RULE_ID', 0),
		'Rule with id 0 has an invalid value for id key. This should be greater than or equal to 1.',
	);
	assert.equal(parseErrorMessage('ERROR_SCHEMA', 7, 'bad shape'), 'bad shape');
	assert.equal(
		parseErrorMessage('ERROR_SCHEMA', 7),
		'Rule with id 7 does not match the Rule type.',
	);
	assert.equal(
		LIMIT_MESSAGES.ruleNotParsed('id 3', 'bad'),
		"Rule with id 3 couldn't be parsed. Parse error: bad.",
	);
	assert.equal(
		LIMIT_MESSAGES.indexingRuleLimit('2'),
		'Ruleset with id 2 exceeds the indexing rule limit and will be ignored.',
	);
});
