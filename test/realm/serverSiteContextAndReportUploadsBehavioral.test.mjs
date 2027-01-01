import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadSiteContext() {
	const calls = [];
	globalThis.__testSiteContext = {
		calls,
		hints: {},
		upgrade: false,
	};
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/siteContext.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/clientHints$/ }, () => ({
						path: 'stub:clientHints',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/insecureRequests$/ }, () => ({
						path: 'stub:insecureRequests',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'stub:clientHints') {
							return {
								contents: `
									export async function departingHints(ref, top, dir) {
										globalThis.__testSiteContext.calls.push(['departingHints', ref, top, dir]);
										return globalThis.__testSiteContext.hints;
									}
									export function arrivingHints(hints, ref, dir, topLevel) {
										globalThis.__testSiteContext.calls.push(['arrivingHints', hints, ref, dir, topLevel]);
									}
								`,
								loader: 'js',
							};
						}
						return {
							contents: `
								export function upgradesInsecure(_hdr, ref) {
									globalThis.__testSiteContext.calls.push(['upgradesInsecure', ref]);
									return globalThis.__testSiteContext.upgrade;
								}
								export function rememberUpgradeInsecure(ref) {
									globalThis.__testSiteContext.calls.push(['rememberUpgradeInsecure', ref]);
								}
							`,
							loader: 'js',
						};
					});
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
	return { mod, state: globalThis.__testSiteContext };
}

async function loadReportUploads() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/reportUploads.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('siteContext: contextDeparture and contextArrived forward hints and upgradeInsecure', async () => {
	const { mod, state } = await loadSiteContext();
	try {
		assert.equal(
			await mod.contextDeparture(null, null, '/stomp/a/'),
			undefined,
		);

		state.hints = { policy: 'p' };
		state.upgrade = true;
		const dep = await mod.contextDeparture(
			'https://parent.example/',
			'https://top.example/',
			'/stomp/a/',
		);
		assert.deepEqual(dep, {
			hints: { policy: 'p' },
			upgradeInsecure: true,
		});

		state.hints = {};
		state.upgrade = true;
		assert.deepEqual(
			await mod.contextDeparture('https://parent.example/', null, '/stomp/a/'),
			{ upgradeInsecure: true },
		);

		state.calls.length = 0;
		mod.contextArrived(undefined, 'https://r/', '/stomp/b/', false);
		assert.deepEqual(state.calls, []);

		mod.contextArrived(
			{ hints: { a: 1 }, upgradeInsecure: true },
			'https://r/',
			'/stomp/b/',
			true,
		);
		assert.deepEqual(state.calls, [
			['arrivingHints', { a: 1 }, 'https://r/', '/stomp/b/', true],
			['rememberUpgradeInsecure', 'https://r/'],
		]);

		// upgradeInsecure without referrer does not record
		state.calls.length = 0;
		mod.contextArrived({ upgradeInsecure: true }, null, '/stomp/b/', false);
		assert.deepEqual(state.calls, []);
	} finally {
		delete globalThis.__testSiteContext;
	}
});

test('reportUploads: reportingEndpoints parses dictionary, filters trustworthy, and queueReport uploads same-origin', async () => {
	const { reportingEndpoints, queueReport } = await loadReportUploads();
	const httpsPage = new URL('https://app.example/page');

	// http pages return undefined
	assert.equal(
		reportingEndpoints(
			'default="https://r.example/e"',
			new URL('http://app.example/'),
		),
		undefined,
	);
	assert.equal(reportingEndpoints(null, httpsPage), undefined);

	// last duplicate wins; relative URL resolves; insecure non-loopback dropped; loopback http kept
	const parsed = reportingEndpoints(
		'default="https://old.example/r", default="/reports", local="http://127.0.0.1:8080/r", bad="http://evil.example/r", escaped="https://esc.example/a\\/b"',
		httpsPage,
	);
	assert.equal(Object.getPrototypeOf(parsed), null);
	assert.deepEqual(
		{ ...parsed },
		{
			default: 'https://app.example/reports',
			local: 'http://127.0.0.1:8080/r',
			escaped: 'https://esc.example/a/b',
		},
	);

	// same-origin upload sends sorted JSON with cookie and no preflight
	const requests = [];
	const uploader = {
		cookie: async () => 'sid=abc',
		bare: {
			fetch: async (url, init) => {
				requests.push({ url, init });
				return new Response(null, { status: 204 });
			},
		},
	};
	await queueReport(
		uploader,
		new URL('https://app.example/reports'),
		JSON.stringify({
			type: 'csp-violation',
			url: 'https://app.example/page',
			body: { z: 1, a: 2 },
		}),
	);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].init.method, 'POST');
	const headers = Object.fromEntries(requests[0].init.headers);
	assert.equal(headers['content-type'], 'application/reports+json');
	assert.equal(headers.cookie, 'sid=abc');
	assert.equal(headers.origin, 'https://app.example');
	const payload = JSON.parse(requests[0].init.body);
	assert.equal(payload.length, 1);
	assert.deepEqual(Object.keys(payload[0]), [
		'age',
		'body',
		'type',
		'url',
		'user_agent',
	]);
	assert.deepEqual(Object.keys(payload[0].body), ['a', 'z']);

	// malformed JSON or untrustworthy endpoint resolves without uploading
	await queueReport(uploader, new URL('http://insecure.example/r'), '{}');
	await queueReport(uploader, new URL('https://app.example/reports'), '{bad');
	assert.equal(requests.length, 1);
});
