import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-vault-autofill-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const engineOut = join(outDir, 'autofill.mjs');
	const typesOut = join(outDir, 'types.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vault/AutofillEngine.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: engineOut,
		}),
		esbuild.build({
			entryPoints: ['src/vault/types.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: typesOut,
		}),
	]);
	const [engine, types] = await Promise.all([
		import(pathToFileURL(engineOut).href),
		import(pathToFileURL(typesOut).href),
	]);
	return {
		engine,
		types,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('AutofillEngine getRegistrableDomain handles trailing dots, multi-part suffixes, and IPs (E1247)', async () => {
	const { engine, cleanup } = await loadModules();
	try {
		const { getRegistrableDomain } = engine;
		assert.equal(getRegistrableDomain('www.example.com.'), 'example.com');
		assert.equal(getRegistrableDomain('sub.app.co.uk'), 'app.co.uk');
		assert.equal(getRegistrableDomain('user.github.io'), 'user.github.io');
		assert.equal(getRegistrableDomain('127.0.0.1'), '127.0.0.1');
		assert.equal(getRegistrableDomain('localhost'), 'localhost');
	} finally {
		cleanup();
	}
});

test('AutofillEngine matchCredentialsForUrl enforces multi-tenant isolation, HTTPS downgrade, deletedDate, and neverSaveHosts (E1247)', async () => {
	const { engine, types, cleanup } = await loadModules();
	try {
		const { matchCredentialsForUrl } = engine;
		const { CipherType, UriMatchType } = types;

		const makeLogin = (id, uri, extra = {}) => ({
			id,
			type: CipherType.Login,
			name: id,
			login: {
				username: 'u',
				password: 'p',
				uris: [{ uri, match: UriMatchType.Domain }],
			},
			...extra,
		});

		const ciphers = [
			makeLogin('tenant-a', 'https://tenant-a.github.io/login'),
			makeLogin('https-only', 'https://secure.example.com/login'),
			makeLogin('deleted', 'https://app.example.com/login', {
				deletedDate: '2026-01-01T00:00:00.000Z',
			}),
			makeLogin('never-host', 'https://blocked.example.org/login'),
		];

		// Multi-tenant isolation on github.io
		assert.deepEqual(
			matchCredentialsForUrl('https://tenant-a.github.io/signin', ciphers).map(
				(c) => c.id,
			),
			['tenant-a'],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://tenant-b.github.io/signin', ciphers),
			[],
		);

		// HTTPS -> HTTP downgrade blocked
		assert.deepEqual(
			matchCredentialsForUrl('http://secure.example.com/login', ciphers),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://secure.example.com/login', ciphers).map(
				(c) => c.id,
			),
			['https-only'],
		);

		// deletedDate skipped
		assert.deepEqual(
			matchCredentialsForUrl('https://app.example.com/login', ciphers).map(
				(c) => c.id,
			),
			['https-only'],
		);

		// neverSaveHosts blocks match
		assert.deepEqual(
			matchCredentialsForUrl('https://blocked.example.org/login', ciphers, [
				'blocked.example.org',
			]),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://blocked.example.org/login', ciphers).map(
				(c) => c.id,
			),
			['never-host'],
		);
	} finally {
		cleanup();
	}
});
