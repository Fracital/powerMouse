import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-policies-insecure-entry.mjs`;
const bundle = `${outDir}server-policies-insecure.mjs`;

writeFileSync(
	entry,
	`export { rememberEmbedderPolicy, embedderPolicyOf } from ${JSON.stringify(`${root}src/server/embedderPolicies.ts`)};
export { formFields, insecureFormPage } from ${JSON.stringify(`${root}src/server/insecureForm.ts`)};
export { rememberUpgradeInsecure, upgradesInsecure } from ${JSON.stringify(`${root}src/server/insecureRequests.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	rememberEmbedderPolicy,
	embedderPolicyOf,
	formFields,
	insecureFormPage,
	rememberUpgradeInsecure,
	upgradesInsecure,
} = await import(pathToFileURL(bundle).href);

test('embedderPolicies tracks policies by client and URL (ignoring hashes) and clears with null', () => {
	assert.equal(embedderPolicyOf('c1', 'https://host.example/p1'), null);
	rememberEmbedderPolicy('https://host.example/p1#top', 'c1', {
		policy: 'require-corp',
	});
	assert.equal(embedderPolicyOf('c1')?.policy, 'require-corp');
	// New client inherits by URL lookup and caches onto c2
	assert.equal(
		embedderPolicyOf('c2', 'https://host.example/p1#other')?.policy,
		'require-corp',
	);
	assert.equal(embedderPolicyOf('c2')?.policy, 'require-corp');

	// Null clears both client and previously stored URL entry
	rememberEmbedderPolicy('https://host.example/p1', 'c1', null);
	assert.equal(embedderPolicyOf('c1'), null);
	assert.equal(embedderPolicyOf(undefined, 'https://host.example/p1'), null);
});

test('insecureForm extracts safe form fields and escapes HTML in interstitial page', async () => {
	assert.deepEqual(
		await formFields(new Request('https://example.com/', { method: 'GET' })),
		[],
	);
	assert.equal(
		await formFields(
			new Request('https://example.com/', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
			}),
		),
		null,
	);
	const post = new Request('https://example.com/', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'a=1&b=%3Cscript%3E',
	});
	assert.deepEqual(await formFields(post), [
		['a', '1'],
		['b', '<script>'],
	]);

	const page = insecureFormPage(
		'/stomp/1/html/http://insecure.example/"onclick=x',
		'POST',
		[['q', '<tag>&"quote"']],
		'application/x-www-form-urlencoded',
	);
	const html = await page.text();
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('cache-control'), 'no-store');
	assert.ok(html.includes('id="proceed-button"'));
	assert.ok(html.includes('&lt;tag&gt;&amp;&quot;quote&quot;'));
	assert.ok(!html.includes('"onclick=x'));
});

test('insecureRequests remembers upgrade-insecure-requests by URL and client id', () => {
	assert.equal(upgradesInsecure('u1', 'https://host.example/u'), false);
	rememberUpgradeInsecure('https://host.example/u#section', 'u1');
	assert.equal(upgradesInsecure('u1'), true);
	assert.equal(upgradesInsecure('u2', 'https://host.example/u#other'), true);
	// Cached onto u2 after URL match
	assert.equal(upgradesInsecure('u2'), true);
});
