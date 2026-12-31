import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadVaultClient() {
	const outDir = join(
		tmpdir(),
		`stomp-vault-client-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'VaultClient.mjs');
	await esbuild.build({
		entryPoints: ['src/vault/VaultClient.ts'],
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

function makeMemoryStorage() {
	const map = new Map();
	return {
		getItem: (k) => map.get(k) ?? null,
		setItem: (k, v) => map.set(k, v),
		removeItem: (k) => map.delete(k),
	};
}

test('vault VaultClient local lifecycle, CRUD, neverSaveHosts, lock/unlock, and export', async () => {
	const { mod, cleanup } = await loadVaultClient();
	const storage = makeMemoryStorage();
	const client = new mod.VaultClient({
		storage,
		namespace: 'test-ns',
		deviceId: 'dev-1',
	});
	try {
		assert.equal(client.getStatus().state, 'signed_out');
		assert.equal(client.isUnlocked(), false);

		const states = [];
		const unsub = client.onChange((s) => states.push(s.state));

		// neverSaveHosts
		client.addNeverSaveHost('https://Never.Test/login');
		assert.equal(client.isNeverSaveUrl('https://never.test/other'), true);
		client.removeNeverSaveHost('never.test');
		assert.equal(client.isNeverSaveUrl('https://never.test/other'), false);

		// Setup local vault with low iteration count for fast test execution
		const status = await client.setupLocalVault(
			'MasterPass!23',
			'alice@example.com',
			1000,
		);
		assert.equal(status.state, 'unlocked');
		assert.equal(status.email, 'alice@example.com');
		assert.equal(client.isUnlocked(), true);
		assert.ok(states.includes('unlocked'));

		// Folder CRUD
		const folder = await client.createFolder('Work');
		assert.equal(client.getFolders().length, 1);
		const renamed = await client.updateFolder(folder.id, 'Personal');
		assert.equal(renamed.name, 'Personal');

		// Cipher CRUD & search
		const cipher = await client.createCipher({
			type: 1,
			name: 'GitHub',
			folderId: folder.id,
			favorite: true,
			login: {
				username: 'alice',
				password: 'super-secret-password-99!',
				uris: [{ uri: 'https://github.com/login', match: 0 }],
			},
		});
		assert.equal(client.getCiphers().length, 1);
		assert.equal(client.searchCiphers('git').length, 1);
		assert.equal(client.searchCiphers('nonexistent').length, 0);

		const updated = await client.updateCipher(cipher.id, {
			name: 'GitHub Pro',
		});
		assert.equal(updated.name, 'GitHub Pro');

		// Soft delete & restore
		await client.deleteCipher(cipher.id, true);
		assert.equal(client.getStatus().cipherCount, 0);
		await client.restoreCipher(cipher.id);
		assert.equal(client.getStatus().cipherCount, 1);

		// Lock & unlock (wrong password fails, right password succeeds)
		client.lock();
		assert.equal(client.getStatus().state, 'locked');
		assert.equal(client.getCiphers().length, 0);
		await assert.rejects(() => client.unlock('wrong-password'), Error);
		await client.unlock('MasterPass!23');
		assert.equal(client.getStatus().state, 'unlocked');
		assert.equal(client.getCiphers()[0].name, 'GitHub Pro');

		// Export encrypted JSON
		const exported = JSON.parse(client.exportEncryptedJson());
		assert.equal(exported.encrypted, true);
		assert.equal(exported.namespace, 'test-ns');
		assert.equal(exported.items.length, 1);

		// Cleanup folder & hard delete cipher
		await client.deleteFolder(folder.id);
		assert.equal(client.getFolders().length, 0);
		await client.deleteCipher(cipher.id, false);
		assert.equal(client.getCiphers().length, 0);

		// Logout
		await client.logout();
		assert.equal(client.getStatus().state, 'signed_out');
		unsub();
	} finally {
		client.destroy();
		cleanup();
	}
});
