import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-rewrite-pool-ready-entry.mjs`;
const bundle = `${outDir}server-rewrite-pool-ready.mjs`;

writeFileSync(
	entry,
	`export { RewritePool } from ${JSON.stringify(`${root}src/server/rewritePool.ts`)};
export { REWRITE_READY } from ${JSON.stringify(`${root}src/rewriteMessages.ts`)};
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

const { RewritePool, REWRITE_READY } = await import(pathToFileURL(bundle).href);

test('RewritePool waitReady settles false when empty/closed/timed-out and true on REWRITE_READY', async () => {
	const empty = new RewritePool([], 100);
	assert.equal(empty.live, false);
	assert.equal(await empty.waitReady(50), false);

	const ch1 = new MessageChannel();
	const pool1 = new RewritePool([ch1.port1], 500);
	assert.equal(pool1.live, false);
	const readyPromise = pool1.waitReady(500);
	ch1.port2.postMessage({ [REWRITE_READY]: true });
	assert.equal(await readyPromise, true);
	assert.equal(pool1.live, true);
	assert.equal(await pool1.waitReady(0), true);
	pool1.close();
	assert.equal(pool1.live, false);
	ch1.port2.close();

	const ch2 = new MessageChannel();
	const pool2 = new RewritePool([ch2.port1], 500);
	const closedWait = pool2.waitReady(500);
	pool2.close();
	assert.equal(await closedWait, false);
	ch2.port2.close();
});
