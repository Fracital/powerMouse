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

test('DnrEngine enforces requestMethods, excludedRequestMethods, and domainType thirdParty/firstParty', async () => {
	const { DnrEngine, compileStatic } = await loadDnr();

	const compiled = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: 'methods.example',
					requestMethods: ['post', 'put'],
				},
			},
			{
				id: 2,
				priority: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: 'excl.example',
					excludedRequestMethods: ['get', 'head'],
				},
			},
			{
				id: 3,
				priority: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: 'tp.example',
					domainType: 'thirdParty',
				},
			},
			{
				id: 4,
				priority: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: 'fp.example',
					domainType: 'firstParty',
				},
			},
		],
		{ id: 'rs1', path: 'rules.json' },
	);
	assert.equal(compiled.error, undefined);

	const engine = new DnrEngine();
	engine.install({
		id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
		installTime: 1,
		permissions: {
			declarativeNetRequest: true,
			hostPermissions: ['<all_urls>'],
		},
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
	});

	const req = (url, method = 'get', initiator = 'https://site.example') => ({
		url,
		method,
		type: 'xmlhttprequest',
		tabId: 1,
		frame: null,
		initiator,
	});

	// requestMethods
	assert.equal(
		engine.beforeRequest(req('https://methods.example/a', 'post')).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest(req('https://methods.example/a', 'put')).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest(req('https://methods.example/a', 'get')).outcome.type,
		'none',
	);

	// excludedRequestMethods
	assert.equal(
		engine.beforeRequest(req('https://excl.example/a', 'get')).outcome.type,
		'none',
	);
	assert.equal(
		engine.beforeRequest(req('https://excl.example/a', 'head')).outcome.type,
		'none',
	);
	assert.equal(
		engine.beforeRequest(req('https://excl.example/a', 'delete')).outcome.type,
		'block',
	);

	// domainType: thirdParty
	assert.equal(
		engine.beforeRequest(
			req('https://tp.example/a', 'get', 'https://other.example'),
		).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest(
			req('https://tp.example/a', 'get', 'https://sub.tp.example'),
		).outcome.type,
		'none',
	);

	// domainType: firstParty
	assert.equal(
		engine.beforeRequest(
			req('https://fp.example/a', 'get', 'https://fp.example'),
		).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest(
			req('https://fp.example/a', 'get', 'https://other.example'),
		).outcome.type,
		'none',
	);
});
