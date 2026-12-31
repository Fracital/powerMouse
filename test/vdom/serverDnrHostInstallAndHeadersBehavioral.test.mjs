import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { DnrHost } from './src/server/dnr.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('DnrHost install, beforeRequest hit/miss/allow, invalid ruleset warning, and uninstall', async () => {
	const { DnrHost } = await loadDnr();
	const host = new DnrHost();
	assert.equal(host.active, false);
	assert.equal(
		host.beforeRequest({
			url: 'https://ads.example/banner.js',
			method: 'GET',
			destination: 'script',
		}),
		null,
	);

	// Install valid ruleset from JSON string + allow rule overriding block rule.
	const warnings = host.install({
		id: 'ext-1',
		rulesets: [
			{
				id: 'rs-1',
				enabled: true,
				rules: JSON.stringify([
					{
						id: 1,
						priority: 1,
						action: { type: 'block' },
						condition: {
							urlFilter: '||ads.example/',
							resourceTypes: ['script'],
						},
					},
					{
						id: 2,
						priority: 2,
						action: { type: 'allow' },
						condition: {
							urlFilter: '||ads.example/allowed.js',
							resourceTypes: ['script'],
						},
					},
				]),
			},
		],
	});
	assert.equal(host.active, true);
	assert.ok(Array.isArray(warnings));

	// Block hit.
	const blocked = host.beforeRequest({
		url: 'https://ads.example/tracker.js',
		method: 'GET',
		destination: 'script',
	});
	assert.ok(blocked);
	assert.equal(blocked.outcome.type, 'block');

	// Allow override.
	const allowed = host.beforeRequest({
		url: 'https://ads.example/allowed.js',
		method: 'GET',
		destination: 'script',
	});
	assert.ok(allowed);
	assert.equal(allowed.outcome.type, 'none');

	// Miss (different host).
	const miss = host.beforeRequest({
		url: 'https://good.example/app.js',
		method: 'GET',
		destination: 'script',
	});
	assert.ok(miss);
	assert.equal(miss.outcome.type, 'none');

	// Uninstall deactivates host.
	host.uninstall('ext-1');
	assert.equal(host.active, false);
	assert.equal(
		host.beforeRequest({
			url: 'https://ads.example/tracker.js',
			method: 'GET',
			destination: 'script',
		}),
		null,
	);

	// Invalid JSON ruleset yields an error message in warnings.
	const badWarnings = host.install({
		id: 'ext-bad',
		rulesets: [{ id: 'rs-bad', enabled: true, rules: '{not-json' }],
	});
	assert.ok(badWarnings.length > 0);
	host.uninstall('ext-bad');
});

test('DnrHost handles redirect rules in beforeRequest and reports host permissions denied', async () => {
	const { DnrHost } = await loadDnr();
	const host = new DnrHost();
	host.install({
		id: 'ext-redir',
		hostPermissions: ['https://allowed.example/*'],
		rulesets: [
			{
				id: 'rs-r',
				enabled: true,
				rules: [
					{
						id: 1,
						priority: 1,
						action: {
							type: 'redirect',
							redirect: { url: 'https://target.example/new.js' },
						},
						condition: {
							urlFilter: '||allowed.example/old.js',
							resourceTypes: ['script'],
						},
					},
					{
						id: 2,
						priority: 1,
						action: {
							type: 'redirect',
							redirect: { url: 'https://target.example/nope.js' },
						},
						condition: {
							urlFilter: '||denied.example/old.js',
							resourceTypes: ['script'],
						},
					},
				],
			},
		],
	});

	const hit = host.beforeRequest({
		url: 'https://allowed.example/old.js',
		method: 'GET',
		destination: 'script',
	});
	assert.equal(hit?.outcome.type, 'redirect');
	assert.equal(hit?.outcome.redirectUrl, 'https://target.example/new.js');

	// Without host permission for denied.example, redirect is not applied.
	const denied = host.beforeRequest({
		url: 'https://denied.example/old.js',
		method: 'GET',
		destination: 'script',
	});
	assert.equal(denied?.outcome.type, 'none');
	assert.equal(denied?.outcome.redirectUrl, undefined);
});
