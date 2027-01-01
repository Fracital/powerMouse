import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVault() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { matchCredentialsForUrl } from './src/vault/AutofillEngine.ts';
				export { CipherType, UriMatchType } from './src/vault/types.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('AutofillEngine: parsed URI cache preserves Domain/Host/HTTPS/neverSaveHosts parity', async () => {
	const { matchCredentialsForUrl, CipherType, UriMatchType } =
		await loadVault();
	const makeCipher = (id, name, uri, match, favorite = false) => ({
		id,
		type: CipherType.Login,
		name,
		favorite,
		login: { uris: [{ uri, match }] },
	});

	const ciphers = [
		makeCipher(
			'dom',
			'Domain',
			'https://app.example.com/login',
			UriMatchType.Domain,
		),
		makeCipher(
			'host',
			'Host',
			'https://api.example.com:8443/v1',
			UriMatchType.Host,
		),
		makeCipher('http', 'Http', 'http://sub.example.com/', UriMatchType.Domain),
		makeCipher('bad', 'Bad', 'ftp://files.example.com/', UriMatchType.Domain),
		makeCipher('invalid', 'Invalid', ':::bad:::', UriMatchType.Domain),
	];

	// HTTPS target matches exact host (rank 3) and subdomain (rank 1)
	assert.deepEqual(
		matchCredentialsForUrl('https://app.example.com/account', ciphers).map(
			(c) => c.id,
		),
		['dom', 'http'],
	);
	// repeat hit exercises parsedUriCache
	assert.deepEqual(
		matchCredentialsForUrl('https://app.example.com/account', ciphers).map(
			(c) => c.id,
		),
		['dom', 'http'],
	);

	// Host match checks port equality
	assert.deepEqual(
		matchCredentialsForUrl('https://api.example.com:8443/other', ciphers).map(
			(c) => c.id,
		),
		['host', 'dom', 'http'],
	);
	assert.deepEqual(
		matchCredentialsForUrl('https://api.example.com:9000/other', ciphers).map(
			(c) => c.id,
		),
		['dom', 'http'],
	);

	// HTTPS credential never downgrades to HTTP
	assert.deepEqual(
		matchCredentialsForUrl('http://app.example.com/', ciphers).map((c) => c.id),
		['http'],
	);

	// neverSaveHosts blocks matching host
	assert.deepEqual(
		matchCredentialsForUrl('https://app.example.com/', ciphers, [
			'APP.EXAMPLE.COM',
		]),
		[],
	);
});
