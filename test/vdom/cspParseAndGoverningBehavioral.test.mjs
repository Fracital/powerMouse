import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/csp.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	parsePolicies,
	governing,
	browserPolicy,
	browserSources,
	governsWorkerRequests,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#csp-w771`
);

test('parsePolicies splits comma-separated policies, keeps first directive, and strips meta-only exclusions', () => {
	assert.deepEqual(parsePolicies(null, 'enforce', 'header'), []);
	assert.deepEqual(parsePolicies('', 'enforce', 'header'), []);

	const policies = parsePolicies(
		"default-src 'self'; Default-Src https://ignored.example; img-src https://cdn.example data:, script-src 'none'",
		'enforce',
		'header',
	);
	assert.equal(policies.length, 2);
	assert.deepEqual(policies[0].directives.get('default-src'), ["'self'"]);
	assert.deepEqual(policies[0].directives.get('img-src'), [
		'https://cdn.example',
		'data:',
	]);
	assert.deepEqual(policies[1].directives.get('script-src'), ["'none'"]);

	const [meta] = parsePolicies(
		"frame-ancestors 'none'; report-uri /r; sandbox allow-scripts; img-src data:",
		'report',
		'meta',
	);
	assert.equal(meta.disposition, 'report');
	assert.equal(meta.directives.has('frame-ancestors'), false);
	assert.equal(meta.directives.has('report-uri'), false);
	assert.equal(meta.directives.has('sandbox'), false);
	assert.deepEqual(meta.directives.get('img-src'), ['data:']);
});

test('governing follows CSP3 fallback chains and skips strict-dynamic for worker-src', () => {
	const [p1] = parsePolicies(
		"default-src 'none'; child-src https://child.example; script-src 'strict-dynamic' 'nonce-1'",
		'enforce',
		'header',
	);
	assert.equal(governing(p1, 'connect-src')?.name, 'default-src');
	assert.equal(governing(p1, 'frame-src')?.name, 'child-src');
	assert.equal(governing(p1, 'worker-src')?.name, 'child-src');
	assert.equal(governing(p1, 'script-src-elem')?.name, 'script-src');
	assert.equal(governsWorkerRequests(p1), true);

	const [p2] = parsePolicies(
		"script-src 'strict-dynamic' https://cdn.example",
		'enforce',
		'header',
	);
	assert.equal(governing(p2, 'worker-src'), null);
	assert.equal(governsWorkerRequests(p2), true);

	const [p3] = parsePolicies('img-src data:', 'enforce', 'header');
	assert.equal(governing(p3, 'connect-src'), null);
	assert.equal(governsWorkerRequests(p3), false);
});

test('browserSources and browserPolicy rewrite fetch and navigation directives for proxy origin', () => {
	assert.deepEqual(
		browserSources(['https://cdn.example', 'data:'], 'img-src'),
		["'self'", 'blob:', 'data:'],
	);
	assert.deepEqual(browserSources(["'none'"], 'img-src'), ["'self'"]);

	const [policy] = parsePolicies(
		"default-src 'self'; img-src https://img.example data:; base-uri 'self'; form-action 'none'",
		'enforce',
		'header',
	);
	const alwaysMatch = () => true;
	const out = browserPolicy(
		policy,
		alwaysMatch,
		new URL('https://app.example/page'),
	);
	assert.ok(out);
	assert.ok(out.includes("img-src 'self' blob: data:"));
	assert.ok(out.includes("connect-src 'self' blob:"));
	assert.ok(out.includes("base-uri 'self' https://app.example"));
	assert.ok(out.includes("form-action 'none'"));
	assert.equal(out.includes('script-src'), false);

	const [reportForm] = parsePolicies("form-action 'none'", 'report', 'header');
	assert.equal(
		browserPolicy(reportForm, alwaysMatch, undefined, ['https://slot.example']),
		"form-action 'self' https://slot.example",
	);
});
