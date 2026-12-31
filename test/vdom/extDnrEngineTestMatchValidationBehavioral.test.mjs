import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/index.ts';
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

test('DnrEngine testMatchOutcome validates URLs, tabId, responseHeaders shape, and unknown extension', async () => {
	const engine = new mod.DnrEngine();
	const extId = 'e'.repeat(32);

	await assert.rejects(
		() => engine.testMatchOutcome(extId, { url: 'not-a-url', type: 'script' }),
		/Invalid test request URL/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				initiator: 'bad',
				type: 'script',
			}),
		/Invalid test request initiator/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				tabId: -2,
				type: 'script',
			}),
		/Invalid test request tab ID/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				topUrl: 'nope',
				type: 'script',
			}),
		/Invalid test request top URL/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				type: 'script',
				responseHeaders: { 'bad header': ['ok'] },
			}),
		/Invalid header name/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				type: 'script',
				responseHeaders: { 'x-ok': 'not-array' },
			}),
		/must be specified as a list/,
	);
	await assert.rejects(
		() =>
			engine.testMatchOutcome(extId, {
				url: 'https://a.test/',
				type: 'script',
				responseHeaders: { 'x-ok': ['bad value'] },
			}),
		/Invalid header value/,
	);

	// Valid request for an uninstalled extension returns empty matchedRules.
	const empty = await engine.testMatchOutcome(extId, {
		url: 'https://a.test/',
		type: 'script',
		responseHeaders: { 'x-empty': [] },
	});
	assert.deepEqual(empty, { matchedRules: [] });
});
