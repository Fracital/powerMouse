import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-client-requests-entry.mjs`;
const bundle = `${outDir}server-client-requests.mjs`;

writeFileSync(
	entry,
	`export { holdRequest } from ${JSON.stringify(`${root}src/server/clientRequests.ts`)};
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

const { holdRequest } = await import(pathToFileURL(bundle).href);

test('holdRequest releases cleanly and aborts remaining requests once a seen client disappears', async () => {
	let liveClients = [{ id: 'c1' }, { id: 'c2' }];
	globalThis.self = {
		clients: {
			matchAll: async () => liveClients,
		},
	};

	let releasedAborted = false;
	const release = holdRequest('c1', () => {
		releasedAborted = true;
	});

	let secondAborted = false;
	holdRequest('c2', () => {
		throw new Error('abort failed');
	});
	holdRequest('c2', () => {
		secondAborted = true;
	});

	// Wait for initial sweep (0ms timer) to mark c1 and c2 as seen
	await new Promise((resolve) => setTimeout(resolve, 40));
	release();

	// Now c2 disappears; next sweep (1000ms) aborts both of c2's callbacks
	liveClients = [{ id: 'c1' }];
	await new Promise((resolve) => setTimeout(resolve, 1100));

	assert.equal(releasedAborted, false);
	assert.equal(secondAborted, true);
});
