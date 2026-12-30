import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}ext-pack-devtools-sw-entry.mjs`;
const bundle = `${outDir}ext-pack-devtools-sw.mjs`;

writeFileSync(
	entry,
	`export { writeZip, packExtension } from ${JSON.stringify(`${root}src/extensions/pack.ts`)};
export { parseCrx } from ${JSON.stringify(`${root}src/extensions/crx.ts`)};
export { readZip } from ${JSON.stringify(`${root}src/extensions/zip.ts`)};
export { CDPBridge } from ${JSON.stringify(`${root}src/devtools/CDPBridge.ts`)};
export { registerServiceWorkerDomain } from ${JSON.stringify(`${root}src/devtools/domains/serviceWorker.ts`)};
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
	writeZip,
	packExtension,
	parseCrx,
	readZip,
	CDPBridge,
	registerServiceWorkerDomain,
} = await import(pathToFileURL(bundle).href);

test('packExtension round-trips through parseCrx/readZip and keeps id when re-signing with PEM', async () => {
	const manifestBytes = new TextEncoder().encode(
		JSON.stringify({ manifest_version: 3, name: 'Packed', version: '1.0' }),
	);
	const bigBytes = new TextEncoder().encode('repeat-'.repeat(200));

	await assert.rejects(() => packExtension({}), /manifest\.json/);
	await assert.rejects(
		() => packExtension({ 'manifest.json': manifestBytes }, 'not-a-pem'),
		/PKCS#8 PEM/,
	);

	const zipBytes = await writeZip({
		'manifest.json': manifestBytes,
		'big.txt': bigBytes,
	});
	const zipEntries = readZip(zipBytes);
	assert.equal(zipEntries.length, 2);
	assert.equal(
		new TextDecoder().decode(await zipEntries[0].read()),
		new TextDecoder().decode(bigBytes),
	);

	const first = await packExtension({
		'manifest.json': manifestBytes,
		'big.txt': bigBytes,
	});
	assert.ok(first.key?.includes('-----BEGIN PRIVATE KEY-----'));
	assert.equal(first.id.length, 32);

	const parsed = parseCrx(first.crx);
	assert.equal(parsed.crxId, first.id);
	const crxEntries = readZip(parsed.zip);
	assert.equal(crxEntries.length, 2);

	const second = await packExtension(
		{ 'manifest.json': manifestBytes, 'big.txt': bigBytes },
		first.key,
	);
	assert.equal(second.key, null);
	assert.equal(second.id, first.id);
});

test('registerServiceWorkerDomain handles lifecycle methods, fetch log cap, and event notifications', async () => {
	const events = [];
	const calls = [];
	let listener = null;
	const bridge = new CDPBridge();
	bridge.onEvent((event) => events.push(event));
	const reg = {
		registrationId: 'r1',
		scopeURL: 'https://example.com/',
		active: {
			versionId: 'v1',
			registrationId: 'r1',
			scriptURL: 'https://example.com/sw.js',
			runningStatus: 'running',
			status: 'activated',
			controlledClients: ['c1'],
		},
	};
	const adapter = {
		listRegistrations: () => [reg],
		unregister: (scope) => calls.push(['unregister', scope]),
		skipWaiting: (scope) => calls.push(['skipWaiting', scope]),
		updateRegistration: (scope) => calls.push(['update', scope]),
		deliverPushMessage: (origin, id, data) =>
			calls.push(['push', origin, id, data]),
		subscribe: (fn) => {
			listener = fn;
			return () => {
				listener = null;
			};
		},
	};

	const { dispose } = registerServiceWorkerDomain(bridge, adapter, {
		maxFetchLogEntries: 2,
	});

	// Enable emits initial registration and version snapshots
	const enabled = await bridge.dispatch({
		id: 1,
		method: 'ServiceWorker.enable',
	});
	assert.deepEqual(enabled.result, {});
	assert.equal(
		events.some((e) => e.method === 'ServiceWorker.workerRegistrationUpdated'),
		true,
	);
	assert.equal(
		events.some((e) => e.method === 'ServiceWorker.workerVersionUpdated'),
		true,
	);

	// Fetch log caps at maxFetchLogEntries (2) and respects limit (including fractional < 1)
	for (let i = 1; i <= 3; i++) {
		listener({
			type: 'fetchIntercepted',
			entry: {
				registrationId: 'r1',
				versionId: 'v1',
				scopeURL: 'https://example.com/',
				requestId: `req-${i}`,
				url: `https://example.com/${i}`,
				method: 'GET',
				outcome: 'responded',
				status: 200,
				timestamp: i,
			},
		});
	}
	const logRes = await bridge.dispatch({
		id: 2,
		method: 'ServiceWorker.getFetchLog',
		params: { limit: 1 },
	});
	assert.equal(logRes.result.entries.length, 1);
	assert.equal(logRes.result.entries[0].requestId, 'req-3');

	const fracRes = await bridge.dispatch({
		id: 6,
		method: 'ServiceWorker.getFetchLog',
		params: { limit: 0.5 },
	});
	assert.equal(fracRes.result.entries.length, 2);

	const inspect = await bridge.dispatch({
		id: 3,
		method: 'ServiceWorker.inspectWorker',
		params: { versionId: 'v1' },
	});
	assert.equal(inspect.result.targetId, 'sw-v1');

	const badInspect = await bridge.dispatch({
		id: 4,
		method: 'ServiceWorker.inspectWorker',
		params: { versionId: '' },
	});
	assert.ok(badInspect.error);

	await bridge.dispatch({
		id: 5,
		method: 'ServiceWorker.deliverPushMessage',
		params: { origin: 'https://example.com', registrationId: 'r1', data: 'hi' },
	});
	assert.deepEqual(calls.at(-1), ['push', 'https://example.com', 'r1', 'hi']);

	dispose();
	assert.equal(listener, null);
});
