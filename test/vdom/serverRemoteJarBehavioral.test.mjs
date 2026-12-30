import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-remotejar-entry.mjs`;
const bundle = `${outDir}server-remotejar.mjs`;

writeFileSync(
	entry,
	`export { RemoteJar, JAR_CHECK_MS } from ${JSON.stringify(`${root}src/server/jarDB.ts`)};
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

const { RemoteJar } = await import(pathToFileURL(bundle).href);

test('RemoteJar routes ops, propagates errors, relays jarChanged, and replays queued calls on bind', async () => {
	const jar = new RemoteJar();
	const changedDomains = [];
	jar.onChanged = (domain) => changedDomains.push(domain);

	// Queue call before any port is bound
	const earlyGet = jar.get('cookies', 'k1');

	const ch = new MessageChannel();
	const received = [];
	ch.port2.onmessage = (ev) => {
		const msg = ev.data;
		received.push(msg);
		if (msg.jarChanged !== undefined) return;
		if (msg.op === 'get' && msg.args[1] === 'k1') {
			ch.port2.postMessage({ jar: msg.jar, result: { value: 'v1' } });
		} else if (msg.op === 'delete') {
			ch.port2.postMessage({ jar: msg.jar, error: 'boom' });
		} else {
			ch.port2.postMessage({ jar: msg.jar, result: 'ok' });
		}
	};

	jar.bind({ port: ch.port1, alive: async () => true });
	assert.deepEqual(await earlyGet, { value: 'v1' });
	assert.equal(await jar.put('cookies', { value: 'v2' }, 'k2'), 'ok');
	assert.equal(await jar.put('cookies', { value: 'v3' }), 'ok');
	assert.equal(await jar.getAll('cookies'), 'ok');
	assert.equal(await jar.getAllKeys('cookies'), 'ok');
	assert.equal(await jar.getAllFromIndex('cookies', 'byDomain', 'x'), 'ok');
	assert.equal(await jar.clear('cookies'), 'ok');
	await assert.rejects(() => jar.delete('cookies', 'bad'), /boom/);

	jar.changed('example.com');
	ch.port2.postMessage({ jarChanged: 'other.example' });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(changedDomains, ['other.example']);
	assert.ok(received.some((m) => m.jarChanged === 'example.com'));

	ch.port1.close();
	ch.port2.close();
});

test('RemoteJar fails over pending calls from a dead port to an older live port', async () => {
	const jar = new RemoteJar();
	const live = new MessageChannel();
	const dead = new MessageChannel();

	live.port2.onmessage = (ev) => {
		live.port2.postMessage({ jar: ev.data.jar, result: 'from-live' });
	};
	// dead.port2 intentionally never responds

	jar.bind({ port: live.port1, alive: async () => true });
	jar.bind({ port: dead.port1, alive: async () => false });

	const result = await jar.get('cookies', 'fallback');
	assert.equal(result, 'from-live');

	live.port1.close();
	live.port2.close();
	dead.port2.close();
});
