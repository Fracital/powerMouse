import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entry) {
	const result = await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VaultCrypto generatePassword and generatePassphrase guard NaN and Infinity bounds', async () => {
	const { generatePassword, generatePassphrase } = await loadModule(
		'src/vault/VaultCrypto.ts',
	);

	assert.equal(generatePassword({ length: Number.NaN }).length, 20);
	assert.equal(
		generatePassword({ length: Number.POSITIVE_INFINITY }).length,
		20,
	);
	assert.equal(generatePassword({ length: 2 }).length, 4);
	assert.equal(generatePassword({ length: 500 }).length, 128);

	const p1 = generatePassphrase({
		words: Number.NaN,
		separator: '-',
		includeNumber: false,
	});
	assert.equal(p1.split('-').length, 5);
	const p2 = generatePassphrase({
		words: Number.POSITIVE_INFINITY,
		separator: '-',
		includeNumber: false,
	});
	assert.equal(p2.split('-').length, 5);
	const p3 = generatePassphrase({
		words: 1,
		separator: '-',
		includeNumber: false,
	});
	assert.equal(p3.split('-').length, 3);
});

test('VaultClient setAutoLockMinutes and updateSettings guard NaN and Infinity', async () => {
	const { VaultClient } = await loadModule('src/vault/VaultClient.ts');
	const client = new VaultClient();

	client.setAutoLockMinutes(Number.NaN);
	assert.equal(client.getSettings().autoLockMinutes, 0);
	client.setAutoLockMinutes(Number.POSITIVE_INFINITY);
	assert.equal(client.getSettings().autoLockMinutes, 0);
	client.setAutoLockMinutes(15.9);
	assert.equal(client.getSettings().autoLockMinutes, 15);

	let reads = 0;
	client.updateSettings({
		get autoLockMinutes() {
			reads += 1;
			return Number.NaN;
		},
	});
	assert.equal(reads, 1);
	assert.equal(client.getSettings().autoLockMinutes, 0);
});
