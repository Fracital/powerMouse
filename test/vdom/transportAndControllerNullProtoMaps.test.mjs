import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('UnifiedHostsTable.toRecord returns a null-prototype map', async () => {
	const { UnifiedHostsTable } = await loadModule(
		'src/transport/localNetwork.ts',
	);
	const table = new UnifiedHostsTable();
	const rec = table.toRecord();
	assert.equal(Object.getPrototypeOf(rec), null);
});

test('parseWireGuardConfig ignores __proto__ INI keys without polluting Object.prototype', async () => {
	const { parseWireGuardConfig } = await loadModule(
		'src/transport/proxyTunnel.ts',
	);
	const ini = [
		'[Interface]',
		'PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
		'Address = 10.0.0.2/32',
		'__proto__ = polluted',
		'[Peer]',
		'PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
		'Endpoint = 1.2.3.4:51820',
		'__proto__ = polluted',
	].join('\n');
	const cfg = parseWireGuardConfig(ini);
	assert.equal(cfg.address, '10.0.0.2/32');
	assert.equal({}.__proto__, Object.prototype);
});

test('controller dynamic header, file, and theme maps use Object.create(null)', () => {
	const extSrc = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	assert.match(
		extSrc,
		/const files: Record<string, ArrayBuffer> = Object\.create\(null\);/,
	);
	assert.match(
		extSrc,
		/const images: ThemeInfo\['theme'\]\['images'\] = Object\.create\(null\);/,
	);

	const idxSrc = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		idxSrc,
		/const loopbackHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		idxSrc,
		/const nativeHeaders: Record<string, string> = Object\.create\(null\);/,
	);
});
