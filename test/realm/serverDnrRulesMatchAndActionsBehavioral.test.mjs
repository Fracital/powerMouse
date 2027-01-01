import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDnr() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/dnr.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('DnrHost compiles and evaluates block, allow, redirect, and modifyHeaders with priority and resourceTypes', async () => {
	const { DnrHost, resourceTypeOf } = await loadDnr();

	const host = new DnrHost();
	const ext = {
		id: 'ext-1',
		hostPermissions: ['*://*.example.com/*', 'https://target.example/*'],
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
							urlFilter: '||ads.example.com/',
							resourceTypes: ['script', 'image'],
						},
					},
					{
						id: 2,
						priority: 2,
						action: { type: 'allow' },
						condition: {
							urlFilter: '||ads.example.com/ok.js',
							resourceTypes: ['script'],
						},
					},
					{
						id: 3,
						priority: 1,
						action: {
							type: 'redirect',
							redirect: { url: 'https://target.example/redir.js' },
						},
						condition: {
							urlFilter: '||old.example.com/a.js',
							resourceTypes: ['script'],
						},
					},
					{
						id: 4,
						priority: 1,
						action: {
							type: 'modifyHeaders',
							requestHeaders: [
								{ header: 'x-dnr', operation: 'set', value: 'yes' },
							],
							responseHeaders: [
								{ header: 'x-remove', operation: 'remove' },
								{ header: 'x-resp', operation: 'set', value: '1' },
							],
						},
						condition: {
							urlFilter: '||api.example.com/',
							resourceTypes: ['xmlhttprequest'],
						},
					},
				]),
			},
		],
	};

	const warnings = await host.install(ext);
	assert.deepEqual(warnings, []);

	const baseInfo = (url, destination, method = 'GET') => ({
		url: new URL(url),
		method,
		destination,
		mode: 'cors',
		headers: new Headers(),
		clientId: 'c1',
	});

	// resourceTypeOf classification
	assert.equal(
		resourceTypeOf(baseInfo('https://example.com/a.js', 'script')),
		'script',
	);
	assert.equal(
		resourceTypeOf(baseInfo('https://example.com/a.png', 'image')),
		'image',
	);
	assert.equal(
		resourceTypeOf(baseInfo('https://example.com/api', '')),
		'xmlhttprequest',
	);

	// block rule matches script, ignores non-listed xmlhttprequest
	const blocked = host.beforeRequest(
		baseInfo('https://ads.example.com/track.js', 'script'),
	);
	assert.equal(blocked?.outcome.type, 'block');
	assert.equal(
		host.beforeRequest(baseInfo('https://ads.example.com/track.js', ''))
			?.outcome.type,
		'none',
	);

	// higher-priority allow overrides block
	const allowed = host.beforeRequest(
		baseInfo('https://ads.example.com/ok.js', 'script'),
	);
	assert.equal(allowed?.outcome.type, 'none');

	// redirect rule rewrites target URL
	const redirected = host.beforeRequest(
		baseInfo('https://old.example.com/a.js', 'script'),
	);
	assert.equal(redirected?.outcome.type, 'redirect');
	assert.equal(
		redirected?.outcome.redirectUrl,
		'https://target.example/redir.js',
	);

	// modifyHeaders flow matches rule and exposes state action
	const apiReq = baseInfo('https://api.example.com/data', '');
	const apiResult = host.beforeRequest(apiReq);
	assert.ok(apiResult);
	assert.equal(apiResult.outcome.type, 'none');
	assert.equal(apiResult.flow.state.actions.length, 1);
	assert.equal(apiResult.flow.state.actions[0].type, 'modifyHeaders');

	host.uninstall('ext-1');
	assert.equal(
		host.beforeRequest(baseInfo('https://ads.example.com/track.js', 'script')),
		null,
	);
});
