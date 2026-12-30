import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-report-uploads-queue-entry.mjs`;
const bundle = `${outDir}server-report-uploads-queue.mjs`;

writeFileSync(
	entry,
	`export { queueReport } from ${JSON.stringify(`${root}src/server/reportUploads.ts`)};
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

const { queueReport } = await import(pathToFileURL(bundle).href);

test('queueReport drops invalid/insecure reports and delivers sorted application/reports+json', async () => {
	const sent = [];
	const uploader = {
		bare: {
			fetch: async (url, init) => {
				sent.push({ url, init });
				return new Response(null, { status: 204 });
			},
		},
		cookie: async () => 'sid=abc',
	};

	// Untrustworthy endpoint ignored
	await queueReport(
		uploader,
		new URL('http://insecure.example/r'),
		JSON.stringify({
			type: 'csp-violation',
			url: 'https://site.example/',
			body: { z: 1, a: 2 },
		}),
	);
	// Invalid JSON and non-report shape ignored
	await queueReport(uploader, new URL('https://site.example/r'), '{bad');
	await queueReport(
		uploader,
		new URL('https://site.example/r'),
		JSON.stringify({ type: 'x', url: 'https://site.example/', body: [] }),
	);
	assert.equal(sent.length, 0);

	// First valid same-origin report delivers immediately with cookie and sorted keys
	await queueReport(
		uploader,
		new URL('https://site.example/reports'),
		JSON.stringify({
			type: 'csp-violation',
			url: 'https://site.example/page',
			body: { z: 1, a: 2 },
		}),
	);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].url, 'https://site.example/reports');
	assert.equal(sent[0].init.method, 'POST');
	const sentHeaders = Object.fromEntries(sent[0].init.headers);
	assert.equal(sentHeaders['content-type'], 'application/reports+json');
	assert.equal(sentHeaders.cookie, 'sid=abc');
	const payload = JSON.parse(sent[0].init.body);
	assert.equal(payload.length, 1);
	assert.deepEqual(Object.keys(payload[0]), [
		'age',
		'body',
		'type',
		'url',
		'user_agent',
	]);
	assert.deepEqual(Object.keys(payload[0].body), ['a', 'z']);
});
