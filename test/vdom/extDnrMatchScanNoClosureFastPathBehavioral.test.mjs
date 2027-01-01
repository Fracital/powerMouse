import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const res = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`
	);
}

const { DnrEngine } = await load('src/extensions/dnr/engine.ts');
const { compileStatic } = await load('src/extensions/dnr/compile.ts');

test('DnrEngine matcher scanIndex without walk closure matches urlFilter, requestDomains, initiatorDomains, and fallback rules', () => {
	const { ruleset } = compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'ads.example.com/pixel' },
			},
			{
				id: 2,
				priority: 2,
				action: { type: 'block' },
				condition: { requestDomains: ['tracker.org'] },
			},
			{
				id: 3,
				priority: 3,
				action: { type: 'block' },
				condition: {
					initiatorDomains: ['evil.net'],
					resourceTypes: ['script'],
				},
			},
			{
				id: 4,
				priority: 1,
				action: { type: 'block' },
				condition: { resourceTypes: ['ping'] },
			},
		],
		{
			extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
			path: 'rules.json',
			rulesetId: 1,
		},
	);
	const engine = new DnrEngine();
	engine.install({
		id: 'ext-a',
		staticRulesets: [{ id: 's1', enabled: true, ruleset }],
		hostPermissions: ['<all_urls>'],
	});

	assert.equal(
		engine.beforeRequest({
			url: 'https://ads.example.com/pixel.gif',
			initiator: 'https://site.com',
			type: 'image',
			method: 'GET',
			tabId: 1,
			frame: null,
		}).outcome.type,
		'collapse',
	);
	assert.equal(
		engine.beforeRequest({
			url: 'https://sub.tracker.org/a.js',
			initiator: 'https://site.com',
			type: 'script',
			method: 'GET',
			tabId: 1,
			frame: null,
		}).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest({
			url: 'https://cdn.clean.com/b.js',
			initiator: 'https://sub.evil.net',
			type: 'script',
			method: 'GET',
			tabId: 1,
			frame: null,
		}).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest({
			url: 'https://cdn.clean.com/beacon',
			initiator: 'https://site.com',
			type: 'ping',
			method: 'POST',
			tabId: 1,
			frame: null,
		}).outcome.type,
		'block',
	);
	assert.equal(
		engine.beforeRequest({
			url: 'https://cdn.clean.com/app.js',
			initiator: 'https://site.com',
			type: 'script',
			method: 'GET',
			tabId: 1,
			frame: null,
		}).outcome.type,
		'none',
	);
});
