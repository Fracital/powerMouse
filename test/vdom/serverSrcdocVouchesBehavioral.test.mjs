import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-srcdoc-vouches-entry.mjs`;
const bundle = `${outDir}server-srcdoc-vouches.mjs`;

writeFileSync(
	entry,
	`export { vouch, bindCalled, claim, boundClient } from ${JSON.stringify(`${root}src/server/srcdocVouches.ts`)};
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

const { vouch, bindCalled, claim, boundClient } = await import(
	pathToFileURL(bundle).href
);

test('srcdocVouches pairs vouch/claim in both orders, supports bindCalled, and settles empty claim', async () => {
	// vouch before claim
	vouch('tok-1', { origin: 'https://a.example', top: 'https://top.example' });
	claim('tok-1', 'c1');
	const b1 = await boundClient('c1', false);
	assert.equal(b1?.client.origin, 'https://a.example');
	assert.equal(b1?.top, 'https://top.example');

	// claim before vouch while boundClient waits
	const waiting = boundClient('c2', true);
	claim('tok-2', 'c2');
	vouch('tok-2', { origin: 'https://b.example', top: null });
	const b2 = await waiting;
	assert.equal(b2?.client.origin, 'https://b.example');
	assert.equal(b2?.top, null);

	// bindCalled binds origin and full url
	bindCalled('c3', 'https://called.example', 'https://called.example/start');
	const b3 = await boundClient('c3', false);
	assert.equal(b3?.client.origin, 'https://called.example');
	assert.equal(b3?.url, 'https://called.example/start');

	// empty token marks client unbound immediately
	const waitingUnbound = boundClient('c4', true);
	claim('', 'c4');
	assert.equal(await waitingUnbound, null);
});
