import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-srcdoc-visited-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { vouch, claim, boundClient } from ${JSON.stringify(join(process.cwd(), 'src/server/srcdocVouches.ts'))};`,
			`export { rememberVisitedHop, visitedArrived, takeVisitedHop } from ${JSON.stringify(join(process.cwd(), 'src/server/visitedHops.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('srcdocVouches resolves both vouch-first and claim-first waiter races with origin and top preserved (E1039)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { vouch, claim, boundClient } = mod;

		// Vouch arrives before claim
		vouch('tok-vouch-first', {
			origin: 'https://a.example',
			top: 'https://top.example',
		});
		const waitingA = boundClient('client-a', true);
		claim('tok-vouch-first', 'client-a');
		const resA = await waitingA;
		assert.equal(resA.client.origin, 'https://a.example');
		assert.equal(resA.top, 'https://top.example');

		// Claim arrives before vouch
		claim('tok-claim-first', 'client-b');
		const waitingB = boundClient('client-b', true);
		vouch('tok-claim-first', {
			origin: 'https://b.example',
			top: null,
		});
		const resB = await waitingB;
		assert.equal(resB.client.origin, 'https://b.example');
		assert.equal(resB.top, null);

		// Empty token marks client unbound without waiting
		claim('', 'client-unbound');
		assert.equal(await boundClient('client-unbound', true), null);
	} finally {
		cleanup();
	}
});

test('visitedHops enforces single-use take, fragment stripping, and rejects negative hop count (E1039)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { rememberVisitedHop, visitedArrived, takeVisitedHop } = mod;

		const url = 'https://proxy.local/stomp/tab1/html/abc#frag';
		rememberVisitedHop(url, {
			context: { frame: 'https://a.example', top: 'https://top.example' },
			directory: '/stomp/tab1/',
			nested: false,
			hops: 2,
			crossed: true,
		});

		const taken = takeVisitedHop(
			'https://proxy.local/stomp/tab1/html/abc#other',
		);
		assert.deepEqual(taken.context, {
			frame: 'https://a.example',
			top: 'https://top.example',
		});
		assert.equal(taken.directory, '/stomp/tab1/');
		assert.equal(taken.nested, false);
		assert.equal(taken.hops, 2);
		assert.equal(taken.crossed, true);
		// Single-use: second take returns null
		assert.equal(takeVisitedHop(url), null);

		// Negative hop count is rejected by visitedArrived
		visitedArrived('https://proxy.local/stomp/tab1/html/neg', {
			hop: {
				context: { frame: 'https://a.example', top: 'https://top.example' },
				hops: -1,
			},
		});
		assert.equal(
			takeVisitedHop('https://proxy.local/stomp/tab1/html/neg'),
			null,
		);

		// Valid hop accepted by visitedArrived
		visitedArrived('https://proxy.local/stomp/tab1/html/ok', {
			hop: {
				context: { frame: 'https://a.example', top: 'https://top.example' },
				hops: 1,
				nested: 'n1',
			},
		});
		const okTaken = takeVisitedHop('https://proxy.local/stomp/tab1/html/ok');
		assert.deepEqual(okTaken.context, {
			frame: 'https://a.example',
			top: 'https://top.example',
		});
		assert.equal(okTaken.hops, 1);
		assert.equal(okTaken.nested, 'n1');
	} finally {
		cleanup();
	}
});
