import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadInstallCommand() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { installCommand } from './src/controller/extensions.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('installCommand accepts null options for bytes, unpacked files, File, and Web Store string', async () => {
	const { installCommand } = await loadInstallCommand();

	const bytesRes = await installCommand(new Uint8Array([1, 2, 3]), null);
	assert.equal(bytesRes.command.op, 'install');
	assert.equal(bytesRes.command.filename, undefined);
	assert.equal(bytesRes.transfer.length, 1);

	const unpackedRes = await installCommand({ 'manifest.json': '{}' }, null);
	assert.equal(unpackedRes.command.op, 'install');
	assert.equal(unpackedRes.command.filename, undefined);
	assert.equal(unpackedRes.transfer.length, 1);

	const fileRes = await installCommand(new File(['abc'], 'ext.crx'), null);
	assert.equal(fileRes.command.op, 'install');
	assert.equal(fileRes.command.filename, 'ext.crx');

	const storeRes = await installCommand('  abc  ', null);
	assert.deepEqual(storeRes.command, { op: 'install', webStore: 'abc' });
	assert.deepEqual(storeRes.transfer, []);

	const optsRes = await installCommand(new Uint8Array([9]), {
		filename: 'override.crx',
		enabled: false,
		policy: true,
	});
	assert.equal(optsRes.command.filename, 'override.crx');
	assert.equal(optsRes.command.enabled, false);
	assert.equal(optsRes.command.policy, true);
});
