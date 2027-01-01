import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ho-sri-ss-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						HTTPS_ONLY_ROUTE,
						rememberHttpsOnlyUpgrade,
						httpsOnlyUpgradeOf,
						takeHttpsOnlyOffer,
						httpsOnlyPage,
					} from './src/server/httpsOnly.ts';
					export { integrityHolds } from './src/server/integrity.ts';
					export { acknowledgedSends } from './src/transport/socketSends.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('httpsOnly tracks upgrades (hash-stripped, TTL) and issues one-shot offer tokens', async () => {
	const { mod, dir } = await loadModules();
	const realNow = performance.now.bind(performance);
	let fakeNow = 500;
	performance.now = () => fakeNow;
	try {
		assert.equal(mod.HTTPS_ONLY_ROUTE, 'https-only');
		assert.equal(mod.httpsOnlyUpgradeOf('https://proxy.test/r/1'), null);

		mod.rememberHttpsOnlyUpgrade(
			'https://proxy.test/r/1#sec',
			'http://plain.example/page',
		);
		assert.equal(
			mod.httpsOnlyUpgradeOf('https://proxy.test/r/1#other'),
			'http://plain.example/page',
		);

		const res = mod.httpsOnlyPage(
			'http://plain.example/page',
			'/stomp/http',
			'/stomp/https-only',
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const html = await res.text();
		assert.ok(html.includes('<strong>plain.example</strong>'));
		const match = /body:\s*"([0-9a-f]{32})"/.exec(html);
		assert.ok(match, 'expected 32-hex offer token');
		assert.equal(mod.takeHttpsOnlyOffer(match[1]), 'plain.example');
		assert.equal(mod.takeHttpsOnlyOffer(match[1]), null);

		// TTL expiry for upgrades.
		fakeNow += 5 * 60_000 + 1;
		assert.equal(mod.httpsOnlyUpgradeOf('https://proxy.test/r/1'), null);
	} finally {
		performance.now = realNow;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('integrityHolds enforces strongest algorithm and handles empty or malformed marks', async () => {
	const { mod, dir } = await loadModules();
	try {
		const bytes = new TextEncoder().encode('hello');
		const toB64Url = (buf) =>
			Buffer.from(buf)
				.toString('base64')
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
		const sha256 = toB64Url(await crypto.subtle.digest('SHA-256', bytes));
		const sha384 = toB64Url(await crypto.subtle.digest('SHA-384', bytes));
		const bad384 = 'A'.repeat(sha384.length);

		assert.equal(await mod.integrityHolds(bytes, ''), true);
		assert.equal(await mod.integrityHolds(bytes, 'invalid-mark'), true);
		assert.equal(await mod.integrityHolds(bytes, `256-${sha256}`), true);
		assert.equal(
			await mod.integrityHolds(bytes, `256-${'B'.repeat(sha256.length)}`),
			false,
		);
		// Strongest algorithm (384) governs even when 256 matches.
		assert.equal(
			await mod.integrityHolds(bytes, `256-${sha256}.384-${bad384}`),
			false,
		);
		assert.equal(
			await mod.integrityHolds(
				bytes,
				`256-${'B'.repeat(sha256.length)}.384-${sha384}`,
			),
			true,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('acknowledgedSends preserves FIFO notification order across sync, throwing, and async sends', async () => {
	const { mod, dir } = await loadModules();
	try {
		const events = [];
		const resolvers = [];
		const ack = mod.acknowledgedSends(
			(data) => {
				if (data === 'sync') {
					events.push('send:sync');
					return undefined;
				}
				if (data === 'throw') {
					events.push('send:throw');
					throw new Error('boom');
				}
				events.push(`send:${data}`);
				return new Promise((resolve) => {
					resolvers.push(() => {
						events.push(`done:${data}`);
						resolve();
					});
				});
			},
			() => events.push('ack'),
		);

		ack('sync');
		assert.deepEqual(events, ['send:sync', 'ack']);
		ack('throw');
		assert.deepEqual(events, ['send:sync', 'ack', 'send:throw', 'ack']);

		ack('a1');
		ack('a2');
		ack('sync');
		// Resolve a2 before a1: ack must still wait for a1, then a2, then trailing sync.
		resolvers[1]();
		await Promise.resolve();
		assert.equal(events.filter((e) => e === 'ack').length, 2);
		resolvers[0]();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		assert.equal(events.filter((e) => e === 'ack').length, 5);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
