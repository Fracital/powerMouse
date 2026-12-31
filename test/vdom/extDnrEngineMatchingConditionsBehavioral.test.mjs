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

test('DnrEngine matches domainType, initiatorDomains, and requestMethods accurately', () => {
	const extId = 'a'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: '||track.test/',
					domainType: 'thirdParty',
					initiatorDomains: ['news.test'],
					excludedInitiatorDomains: ['safe.news.test'],
					requestMethods: ['post'],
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

	// Matching third-party POST from news.test
	assert.equal(
		engine.beforeRequest({
			url: 'https://track.test/beacon',
			initiator: 'https://news.test',
			type: 'ping',
			method: 'POST',
		}).outcome.type,
		'block',
	);

	// First-party request does not match domainType: thirdParty
	assert.equal(
		engine.beforeRequest({
			url: 'https://track.test/beacon',
			initiator: 'https://track.test',
			type: 'ping',
			method: 'POST',
		}).outcome.type,
		'none',
	);

	// Excluded initiator subdomain does not match
	assert.equal(
		engine.beforeRequest({
			url: 'https://track.test/beacon',
			initiator: 'https://safe.news.test',
			type: 'ping',
			method: 'POST',
		}).outcome.type,
		'none',
	);

	// Wrong HTTP method does not match
	assert.equal(
		engine.beforeRequest({
			url: 'https://track.test/beacon',
			initiator: 'https://news.test',
			type: 'ping',
			method: 'GET',
		}).outcome.type,
		'none',
	);
});
