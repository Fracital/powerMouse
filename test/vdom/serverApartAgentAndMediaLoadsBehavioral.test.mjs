import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-apart-medialoads-entry.mjs`;
const bundle = `${outDir}server-apart-medialoads.mjs`;

writeFileSync(
	entry,
	`export { allowApartAgent, apartAgentResponse, APART_AGENT_PATH, rememberApartClient, anyApartClient, apartClient } from ${JSON.stringify(`${root}src/server/apartAgent.ts`)};
export { recordCrossedMedia, mediaCrossed, registerMediaLoads } from ${JSON.stringify(`${root}src/server/mediaLoads.ts`)};
export { APART_ROUTE } from ${JSON.stringify(`${root}src/isolation.ts`)};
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
	allowApartAgent,
	apartAgentResponse,
	APART_AGENT_PATH,
	rememberApartClient,
	anyApartClient,
	apartClient,
	recordCrossedMedia,
	mediaCrossed,
	registerMediaLoads,
	APART_ROUTE,
} = await import(pathToFileURL(bundle).href);

test('apartAgent validates origin/token, serves HTML once with DIP header, and tracks clients', async () => {
	globalThis.location = { origin: 'https://proxy.example' };
	const token = 'abcdefghijklmnop1234';
	assert.equal(APART_AGENT_PATH.test(`/${APART_ROUTE}/${token}`), true);

	// Foreign origin or invalid token rejected
	allowApartAgent(token, 'https://evil.example/a.js');
	assert.equal(apartAgentResponse(token), null);
	allowApartAgent('short', 'https://proxy.example/a.js');
	assert.equal(apartAgentResponse('short'), null);

	// Same-origin script accepted, HTML attribute escaped, single-use
	allowApartAgent(token, 'https://proxy.example/agent.js?a=1&b="2"');
	const res = apartAgentResponse(token);
	assert.ok(res);
	assert.equal(
		res.headers.get('document-isolation-policy'),
		'isolate-and-credentialless',
	);
	const html = await res.text();
	assert.ok(html.includes('&#38;b=&#34;2&#34;'));
	assert.equal(apartAgentResponse(token), null);

	assert.equal(anyApartClient(), false);
	rememberApartClient(undefined);
	assert.equal(anyApartClient(), false);
	rememberApartClient('c1');
	assert.equal(anyApartClient(), true);
	assert.equal(apartClient('c1'), true);
	assert.equal(apartClient('c2'), false);
});

test('mediaLoads records crossed URLs without fragments and serves registered route', async () => {
	assert.equal(await mediaCrossed('https://host.example/v.mp4'), false);
	await recordCrossedMedia('https://host.example/v.mp4#t=10');
	assert.equal(await mediaCrossed('https://host.example/v.mp4#t=20'), true);

	const router = { routes: new Map() };
	registerMediaLoads(router);
	const handler = [...router.routes.values()][0];
	const res = await handler(
		new Request('https://host.example/media/crossed', {
			method: 'POST',
			body: JSON.stringify(['https://host.example/v.mp4']),
		}),
	);
	assert.equal(await res.json(), true);
});
