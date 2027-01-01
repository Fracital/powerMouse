import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(tmpdir(), `stomp-srv-misc-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const entries = [
		['reportUploads', 'src/server/reportUploads.ts'],
		['insecureRequests', 'src/server/insecureRequests.ts'],
		['hintNames', 'src/server/hintNames.ts'],
		['clientRequests', 'src/server/clientRequests.ts'],
	];
	await Promise.all(
		entries.map(([name, entry]) =>
			esbuild.build({
				entryPoints: [entry],
				bundle: true,
				format: 'esm',
				platform: 'neutral',
				target: 'es2022',
				outfile: join(outDir, `${name}.mjs`),
			}),
		),
	);
	const loaded = {};
	await Promise.all(
		entries.map(async ([name]) => {
			loaded[name] = await import(
				pathToFileURL(join(outDir, `${name}.mjs`)).href
			);
		}),
	);
	return {
		...loaded,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('reportUploads.reportingEndpoints enforces https, loopback, and last-duplicate-wins (E1175)', async () => {
	const { reportUploads, cleanup } = await loadModules();
	try {
		const { reportingEndpoints } = reportUploads;
		const httpsDoc = new URL('https://example.com/app/');
		const httpDoc = new URL('http://example.com/app/');

		assert.equal(
			reportingEndpoints('main="https://r.example/1"', httpDoc),
			undefined,
		);
		assert.equal(reportingEndpoints(null, httpsDoc), undefined);

		const parsed = reportingEndpoints(
			'main="/r1", local="http://127.0.0.1:8080/log", drop="http://evil.example/x", main="https://r.example/2"',
			httpsDoc,
		);
		assert.ok(parsed);
		assert.equal(parsed.main, 'https://r.example/2');
		assert.equal(parsed.local, 'http://127.0.0.1:8080/log');
		assert.equal('drop' in parsed, false);
	} finally {
		cleanup();
	}
});

test('insecureRequests remembers hash-stripped URLs and promotes client ids (E1175)', async () => {
	const { insecureRequests, cleanup } = await loadModules();
	try {
		const { rememberUpgradeInsecure, upgradesInsecure } = insecureRequests;
		rememberUpgradeInsecure('https://proxy.test/s/html/page#frag1');
		assert.equal(
			upgradesInsecure('cid-1', 'https://proxy.test/s/html/page#frag2'),
			true,
		);
		// cid-1 was promoted when its URL matched
		assert.equal(upgradesInsecure('cid-1', 'https://proxy.test/other'), true);
		assert.equal(upgradesInsecure('cid-2', 'https://proxy.test/other'), false);
	} finally {
		cleanup();
	}
});

test('hintNames validates known hints and parses Accept-CH structured lists (E1175)', async () => {
	const { hintNames, cleanup } = await loadModules();
	try {
		const { isHintName, parseAcceptCH } = hintNames;
		assert.equal(isHintName('sec-ch-ua-platform'), true);
		assert.equal(isHintName('viewport-width'), true);
		assert.equal(isHintName('toString'), false);
		assert.equal(isHintName('not-a-hint'), false);

		assert.deepEqual(parseAcceptCH('   '), []);
		assert.deepEqual(
			parseAcceptCH(
				'Sec-CH-UA-Platform;foo=1, unknown-hint, viewport-width, sec-ch-ua-platform',
			),
			['sec-ch-ua-platform', 'viewport-width'],
		);
		assert.equal(parseAcceptCH('bad token with spaces'), null);
	} finally {
		cleanup();
	}
});

test('clientRequests.holdRequest aborts when a seen client disappears and release prevents abort (E1175)', async () => {
	const { clientRequests, cleanup } = await loadModules();
	const prevSelf = globalThis.self;
	try {
		const { holdRequest } = clientRequests;
		let liveIds = ['c-live', 'c-gone'];
		globalThis.self = {
			clients: {
				matchAll: async () => liveIds.map((id) => ({ id })),
			},
		};

		let goneAborted = 0;
		let releasedAborted = 0;
		holdRequest('c-gone', () => {
			goneAborted++;
		});
		const release = holdRequest('c-live', () => {
			releasedAborted++;
		});

		// First sweep (sweepIn(0)) marks both clients as seen
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(goneAborted, 0);
		assert.equal(releasedAborted, 0);

		// Release c-live, remove c-gone, and hold an unseen client to trigger an immediate sweep
		release();
		liveIds = ['c-trigger'];
		const releaseTrigger = holdRequest('c-trigger', () => {});
		await new Promise((r) => setTimeout(r, 30));
		releaseTrigger();

		assert.equal(goneAborted, 1);
		assert.equal(releasedAborted, 0);
	} finally {
		globalThis.self = prevSelf;
		cleanup();
	}
});
