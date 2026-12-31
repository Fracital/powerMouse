import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
				export { compileStatic } from './src/extensions/dnr/compile.ts';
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

test('DnrEngine isRegexSupported reports valid and unsupported regexes', async () => {
	const engine = new mod.DnrEngine();
	assert.deepEqual(
		await engine.isRegexSupported({ regex: '^https://a\\.test/' }),
		{
			isSupported: true,
		},
	);
	const badSyntax = await engine.isRegexSupported({ regex: '(unclosed' });
	assert.equal(badSyntax.isSupported, false);
	assert.equal(badSyntax.reason, 'syntaxError');

	const noCap = await engine.isRegexSupported({
		regex: '^(a|b)$',
		requireCapturing: true,
	});
	assert.equal(noCap.isSupported, true);
});

test('DnrEngine testMatchOutcome validates request fields, headers, and returns matchedRules', async () => {
	const extId = 'a'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 11,
				action: { type: 'block' },
				condition: {
					urlFilter: '||ads.test/',
					responseHeaders: [{ header: 'x-flag', values: ['yes'] }],
				},
			},
		],
		{
			extensionBase: `chrome-extension://${extId}/`,
			path: 'r.json',
			rulesetId: 1,
		},
	);
	const engine = new mod.DnrEngine();
	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: { declarativeNetRequest: true },
	});

	await assert.rejects(
		() => engine.testMatchOutcome(extId, { url: 'not-a-url', type: 'script' }),
		/Invalid test request URL\./,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				initiator: 'bad',
				type: 'script',
			}),
		/Invalid test request initiator\./,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				tabId: -2,
				type: 'script',
			}),
		/Invalid test request tab ID\./,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				topUrl: 'bad',
				type: 'script',
			}),
		/Invalid test request top URL\./,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				type: 'script',
				responseHeaders: { 'bad name': ['ok'] },
			}),
		/Invalid header name/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				type: 'script',
				responseHeaders: { 'x-a': 'not-array' },
			}),
		/must be specified as a list\./,
	);

	assert.deepEqual(
		await engine.testMatchOutcome('unknown-ext', {
			url: 'https://ads.test/x.js',
			type: 'script',
		}),
		{ matchedRules: [] },
	);

	assert.deepEqual(
		await engine.testMatchOutcome(extId, {
			url: 'https://ads.test/x.js',
			type: 'script',
			responseHeaders: { 'x-flag': ['yes'] },
		}),
		{ matchedRules: [{ ruleId: 11, rulesetId: 'rs1' }] },
	);
});
