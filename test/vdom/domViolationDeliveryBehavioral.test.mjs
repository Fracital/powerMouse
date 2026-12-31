import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleViolationDelivery() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/violationDelivery.ts';
				export { fetchCalls } from './src/inject/dom/loadGrants';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-violation-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-route',
						namespace: 'stub-route',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-route' }, () => ({
						contents: `export function routeXHR(url) { return 'routed:' + url.href; }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
						path: 'stub-stompurl',
						namespace: 'stub-stompurl',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-stompurl' }, () => ({
						contents: `export default { from(url) { return url; } };`,
						loader: 'js',
					}));
					build.onResolve({ filter: /loadGrants$/ }, () => ({
						path: 'stub-loadgrants',
						namespace: 'stub-loadgrants',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-loadgrants' }, () => ({
						contents: `
							export const fetchCalls = [];
							export function loadFetch(_client, url, grant, init) {
								fetchCalls.push({ url, grant, init });
								return Promise.resolve();
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makePolicy(entries) {
	return { directives: new Map(entries) };
}

function makeBody(overrides = {}) {
	return {
		documentURL: 'https://app.test/page',
		referrer: 'https://ref.test/',
		blockedURL: 'https://evil.test/x.js',
		effectiveDirective: 'script-src',
		originalPolicy: "script-src 'self'",
		sourceFile: '',
		lineNumber: 0,
		columnNumber: 0,
		sample: '',
		disposition: 'enforce',
		statusCode: 200,
		...overrides,
	};
}

test('deliverReport sends report-to payload once, omits source fields when empty, and ignores missing endpoints', async () => {
	const { deliverReport, fetchCalls } = await bundleViolationDelivery();
	const client = {
		url: { url: 'https://app.test/page' },
		reportTo: { csp: 'https://collect.test/reports' },
	};
	const policy = makePolicy([
		['report-to', ['csp']],
		['report-uri', ['https://ignored.test/uri']],
	]);
	const body = makeBody();

	// Missing endpoint name does nothing
	deliverReport(client, makePolicy([['report-to', ['unknown']]]), body);
	assert.equal(fetchCalls.length, 0);

	// Client without reportTo map does nothing
	deliverReport({ url: { url: 'https://app.test/' } }, policy, body);
	assert.equal(fetchCalls.length, 0);

	// Valid report-to sends JSON payload with 'reports cors' grant
	deliverReport(client, policy, body);
	// Duplicate body is dropped
	deliverReport(client, policy, body);
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].url, 'routed:https://collect.test/reports');
	assert.equal(fetchCalls[0].grant, 'reports cors');
	assert.equal(fetchCalls[0].init.credentials, 'omit');
	assert.equal(fetchCalls[0].init.keepalive, true);
	assert.equal(fetchCalls[0].init.headers['content-type'], 'application/json');

	const parsed = JSON.parse(fetchCalls[0].init.body);
	assert.equal(parsed.type, 'csp-violation');
	assert.equal(parsed.url, 'https://app.test/page');
	assert.equal('sourceFile' in parsed.body, false);

	// Body with sourceFile preserves source fields
	deliverReport(
		client,
		policy,
		makeBody({
			sourceFile: 'https://app.test/app.js',
			lineNumber: 12,
			columnNumber: 4,
		}),
	);
	assert.equal(fetchCalls.length, 2);
	const parsed2 = JSON.parse(fetchCalls[1].init.body);
	assert.equal(parsed2.body.sourceFile, 'https://app.test/app.js');
	assert.equal(parsed2.body.lineNumber, 12);
	assert.equal(parsed2.body.columnNumber, 4);
});

test('deliverReport sends report-uri payload to valid http(s) endpoints and dedupes per client', async () => {
	const { deliverReport, fetchCalls } = await bundleViolationDelivery();
	const clientA = { url: { url: 'https://app.test/dir/page' } };
	const clientB = { url: { url: 'https://app.test/dir/page' } };
	const policy = makePolicy([
		[
			'report-uri',
			[
				'/csp-rel',
				'https://other.test/r',
				'data:text/plain,no',
				'ftp://bad.test/r',
			],
		],
	]);
	const body = makeBody({
		sourceFile: 'https://app.test/dir/a.js',
		lineNumber: 7,
		columnNumber: 2,
	});

	deliverReport(clientA, policy, body);
	// Duplicate on clientA is skipped
	deliverReport(clientA, policy, body);
	assert.equal(fetchCalls.length, 2);
	assert.equal(fetchCalls[0].url, 'routed:https://app.test/csp-rel');
	assert.equal(fetchCalls[1].url, 'routed:https://other.test/r');
	assert.equal(fetchCalls[0].grant, 'report no-cors');
	assert.equal(fetchCalls[0].init.credentials, 'same-origin');
	assert.equal(
		fetchCalls[0].init.headers['content-type'],
		'application/csp-report',
	);

	const report = JSON.parse(fetchCalls[0].init.body)['csp-report'];
	assert.equal(report['document-uri'], 'https://app.test/page');
	assert.equal(report['violated-directive'], 'script-src');
	assert.equal(report['effective-directive'], 'script-src');
	assert.equal(report['source-file'], 'https://app.test/dir/a.js');
	assert.equal(report['line-number'], 7);
	assert.equal(report['column-number'], 2);

	// Separate client gets its own dedupe set
	deliverReport(clientB, policy, body);
	assert.equal(fetchCalls.length, 4);
});

test('deliverReport ignores policies with no reporting directives', async () => {
	const { deliverReport, fetchCalls } = await bundleViolationDelivery();
	const client = { url: { url: 'https://app.test/' } };
	deliverReport(client, makePolicy([]), makeBody());
	deliverReport(client, makePolicy([['report-uri', []]]), makeBody());
	assert.equal(fetchCalls.length, 0);
});
