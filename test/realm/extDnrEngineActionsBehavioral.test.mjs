import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/engine.ts';
				export { compileStatic } from './src/extensions/dnr/compile.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('DnrEngine handles block, allow override, upgradeScheme, queryTransform removeParams, and modifyHeaders', async () => {
	const { DnrEngine, compileStatic } = await loadDnr();

	const compiled = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example' },
			},
			{
				id: 2,
				priority: 2,
				action: { type: 'allow' },
				condition: { urlFilter: 'ads.example/allow' },
			},
			{
				id: 3,
				priority: 1,
				action: { type: 'upgradeScheme' },
				condition: { urlFilter: 'insecure.example' },
			},
			{
				id: 4,
				priority: 1,
				action: {
					type: 'redirect',
					redirect: {
						transform: {
							queryTransform: { removeParams: ['utm_source', 'fbclid'] },
						},
					},
				},
				condition: { urlFilter: 'track.example' },
			},
			{
				id: 5,
				priority: 1,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [
						{ header: 'x-custom', operation: 'set', value: 'from-dnr' },
					],
					responseHeaders: [
						{ header: 'x-frame-options', operation: 'remove' },
						{ header: 'x-resp', operation: 'set', value: 'ok' },
					],
				},
				condition: { urlFilter: 'hdr.example' },
			},
		],
		{ id: 'rs1', path: 'rules.json' },
	);
	assert.equal(compiled.error, undefined);
	assert.ok(compiled.ruleset);

	const engine = new DnrEngine();
	engine.install({
		id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
		installTime: 1,
		permissions: {
			declarativeNetRequest: true,
			hostPermissions: ['<all_urls>'],
		},
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
	});

	const req = (url, method = 'get') => ({
		url,
		method,
		type: 'xmlhttprequest',
		tabId: 1,
		frame: null,
		initiator: 'https://site.example',
	});

	// Block
	const blocked = engine.beforeRequest(req('https://ads.example/banner.js'));
	assert.equal(blocked.outcome.type, 'block');

	// Higher-priority allow override
	const allowed = engine.beforeRequest(req('https://ads.example/allow/ok.js'));
	assert.equal(allowed.outcome.type, 'none');

	// upgradeScheme
	const upgraded = engine.beforeRequest(req('http://insecure.example/page'));
	assert.equal(upgraded.outcome.type, 'redirect');
	assert.equal(upgraded.outcome.redirectUrl, 'https://insecure.example/page');

	// queryTransform removeParams
	const cleaned = engine.beforeRequest(
		req('https://track.example/p?a=1&utm_source=x&fbclid=y&b=2'),
	);
	assert.equal(cleaned.outcome.type, 'redirect');
	assert.equal(cleaned.outcome.redirectUrl, 'https://track.example/p?a=1&b=2');

	// modifyHeaders (request and response)
	const reqHeaders = new Headers();
	const hdrBefore = engine.beforeRequest(req('https://hdr.example/api'));
	assert.equal(hdrBefore.outcome.type, 'none');
	engine.beforeSendHeaders(hdrBefore.state, reqHeaders);
	assert.equal(reqHeaders.get('x-custom'), 'from-dnr');

	const respLines = [['x-frame-options', 'DENY']];
	const hdrAfter = engine.headersReceived(hdrBefore.state, respLines);
	assert.ok(hdrAfter.lines);
	assert.deepEqual(hdrAfter.lines, [['x-resp', 'ok']]);

	// Unmatched passthrough
	const pass = engine.beforeRequest(req('https://clean.example/ok'));
	assert.equal(pass.outcome.type, 'none');
});
