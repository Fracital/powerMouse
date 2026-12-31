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

test('DnrEngine headersReceived merges modifyHeaders, respects hideResponseHeader, and erases outprioritized actions on allow', () => {
	const extId = 'a'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: {
					type: 'modifyHeaders',
					responseHeaders: [
						{ header: 'x-before', operation: 'set', value: 'b' },
						{ header: 'x-secret', operation: 'remove' },
					],
				},
				condition: { urlFilter: '||resp.test/' },
			},
			{
				id: 2,
				priority: 2,
				action: {
					type: 'modifyHeaders',
					responseHeaders: [
						{ header: 'x-after', operation: 'set', value: 'a' },
					],
				},
				condition: {
					urlFilter: '||resp.test/',
					responseHeaders: [{ header: 'x-trigger', values: ['go'] }],
				},
			},
			{
				id: 3,
				priority: 5,
				action: { type: 'allow' },
				condition: {
					urlFilter: '||resp.test/',
					responseHeaders: [{ header: 'x-allow', values: ['1'] }],
				},
			},
			{
				id: 4,
				priority: 6,
				action: { type: 'block' },
				condition: {
					urlFilter: '||resp.test/',
					responseHeaders: [{ header: 'x-block', values: ['1'] }],
				},
			},
		],
		{
			extensionBase: `chrome-extension://${extId}/`,
			path: 'r.json',
			rulesetId: 1,
		},
	);

	const engine = new mod.DnrEngine({
		hideResponseHeader: (_url, header) => header === 'x-secret',
	});
	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: { declarativeNetRequest: true },
	});

	// Merges beforeRequest + headersReceived modifyHeaders; hides x-secret
	const s1 = engine.beforeRequest({
		url: 'https://resp.test/1',
		type: 'script',
	}).state;
	const r1 = engine.headersReceived(s1, [
		['x-trigger', 'go'],
		['x-secret', 'keep'],
	]);
	assert.equal(r1.outcome.type, 'none');
	assert.deepEqual(r1.lines, [
		['x-trigger', 'go'],
		['x-secret', 'keep'],
		['x-after', 'a'],
		['x-before', 'b'],
	]);
	assert.ok(s1.responseHeaderOps.has('x-after'));

	// Higher-priority allow in headersReceived erases lower-priority modifyHeaders
	const s2 = engine.beforeRequest({
		url: 'https://resp.test/2',
		type: 'script',
	}).state;
	const r2 = engine.headersReceived(s2, [['x-allow', '1']]);
	assert.equal(r2.outcome.type, 'none');
	assert.equal(r2.lines, null);

	// Block in headersReceived returns outcome=block, lines=null
	const s3 = engine.beforeRequest({
		url: 'https://resp.test/3',
		type: 'script',
	}).state;
	const r3 = engine.headersReceived(s3, [['x-block', '1']]);
	assert.equal(r3.outcome.type, 'block');
	assert.equal(r3.lines, null);
});
