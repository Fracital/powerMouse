import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-autofill-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						getRegistrableDomain,
						matchCredentialsForUrl,
					} from './src/vault/AutofillEngine.ts';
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

test('AutofillEngine getRegistrableDomain handles IPv4, IPv6, multi-part suffixes, and malformed literals', async () => {
	const { mod, dir } = await loadModule();
	try {
		assert.equal(mod.getRegistrableDomain('127.0.0.1'), '127.0.0.1');
		assert.equal(mod.getRegistrableDomain('192.168.100.42'), '192.168.100.42');
		assert.equal(mod.getRegistrableDomain('[::1]'), '[::1]');
		assert.equal(mod.getRegistrableDomain('::1'), '::1');
		assert.equal(mod.getRegistrableDomain('sub.app.co.uk.'), 'app.co.uk');
		assert.equal(mod.getRegistrableDomain('a.github.io'), 'a.github.io');
		assert.equal(mod.getRegistrableDomain('localhost'), 'localhost');
		assert.equal(mod.getRegistrableDomain(''), '');
		assert.equal(mod.getRegistrableDomain('1.2.3'), '2.3');
		assert.equal(mod.getRegistrableDomain('1.2.3.4.5'), '4.5');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('AutofillEngine matchCredentialsForUrl respects normalized neverSaveHosts and prevents HTTPS downgrade', async () => {
	const { mod, dir } = await loadModule();
	try {
		const ciphers = [
			{
				id: '1',
				type: 1,
				name: 'App',
				favorite: false,
				login: { uris: [{ uri: 'https://app.example/login' }] },
			},
			{
				id: '2',
				type: 1,
				name: 'Sub',
				favorite: false,
				login: { uris: [{ uri: 'https://sub.app.example/login' }] },
			},
		];
		const never = ['Blocked.Example.', ' tracker.example '];
		assert.deepEqual(
			mod.matchCredentialsForUrl(
				'https://blocked.example/login',
				ciphers,
				never,
			),
			[],
		);
		assert.deepEqual(
			mod.matchCredentialsForUrl('https://TRACKER.example/', ciphers, never),
			[],
		);
		assert.deepEqual(
			mod.matchCredentialsForUrl('http://app.example/login', ciphers, never),
			[],
		);
		const matched = mod.matchCredentialsForUrl(
			'https://app.example/dashboard',
			ciphers,
			never,
		);
		assert.deepEqual(
			matched.map((c) => c.id),
			['1', '2'],
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
