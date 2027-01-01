import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { writeZip, packExtension } = await loadModule('src/extensions/pack.ts');
const { EXTENSION_ID, parseCrx } = await loadModule('src/extensions/crx.ts');
const { readZip } = await loadModule('src/extensions/zip.ts');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe('src/extensions/pack', () => {
	test('writeZip is deterministic regardless of key order and round-trips through readZip', async () => {
		const manifest = encoder.encode(
			JSON.stringify({ manifest_version: 3, name: 'Test Ext', version: '1.0' }),
		);
		const script = encoder.encode('console.log("hello");\n'.repeat(40));
		const tiny = encoder.encode('ok');

		const zipA = await writeZip({
			'z.txt': tiny,
			'manifest.json': manifest,
			'content.js': script,
		});
		const zipB = await writeZip({
			'content.js': script,
			'manifest.json': manifest,
			'z.txt': tiny,
		});
		assert.deepEqual(zipA, zipB);

		const entries = readZip(zipA);
		assert.deepEqual(
			entries.map((entry) => entry.name),
			['content.js', 'manifest.json', 'z.txt'],
		);
		assert.equal(entries[0].method, 8);
		assert.equal(entries[2].method, 0);
		assert.equal(
			decoder.decode(await entries[0].read()),
			decoder.decode(script),
		);
		assert.deepEqual(await entries[1].read(), manifest);
		assert.deepEqual(await entries[2].read(), tiny);
	});

	test('packExtension rejects missing manifest.json and non-PKCS8 PEM keys', async () => {
		await assert.rejects(
			() => packExtension({ 'index.js': encoder.encode('1') }),
			/needs a manifest\.json at its root/,
		);
		await assert.rejects(
			() =>
				packExtension(
					{ 'manifest.json': encoder.encode('{}') },
					'-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
				),
			/PKCS#8 PEM/,
		);
	});

	test('packExtension -> parseCrx -> readZip round-trip preserves bytes and re-signing key id', async () => {
		const manifestText = JSON.stringify({
			manifest_version: 3,
			name: 'Pack Roundtrip',
			version: '0.1.0',
		});
		const contentText = 'export const value = 42;\n'.repeat(30);
		const files = {
			'manifest.json': encoder.encode(manifestText),
			'background.js': encoder.encode(contentText),
		};

		const first = await packExtension(files);
		assert.match(first.id, EXTENSION_ID);
		assert.ok(first.key?.includes('-----BEGIN PRIVATE KEY-----'));

		const parsed = parseCrx(first.crx);
		assert.equal(parsed.crxId, first.id);
		assert.equal(parsed.publicKey, null);

		const entries = readZip(parsed.zip);
		assert.deepEqual(
			entries.map((entry) => entry.name),
			['background.js', 'manifest.json'],
		);
		assert.equal(decoder.decode(await entries[0].read()), contentText);
		assert.equal(decoder.decode(await entries[1].read()), manifestText);

		const second = await packExtension(files, first.key);
		assert.equal(second.key, null);
		assert.equal(second.id, first.id);
		assert.equal(parseCrx(second.crx).crxId, first.id);
	});
});
