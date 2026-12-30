import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let proxyTunnel;
let localNetwork;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-ctrl-transport-proto-'));
	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/transport/proxyTunnel.ts')],
			outfile: join(tempDir, 'proxyTunnel.mjs'),
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/transport/localNetwork.ts')],
			outfile: join(tempDir, 'localNetwork.mjs'),
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			target: 'es2022',
		}),
	]);
	proxyTunnel = await import(
		pathToFileURL(join(tempDir, 'proxyTunnel.mjs')).href
	);
	localNetwork = await import(
		pathToFileURL(join(tempDir, 'localNetwork.mjs')).href
	);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('parseWireGuardConfig ignores __proto__ keys in INI sections', () => {
	const ini = [
		'[Interface]',
		'__proto__ = polluted',
		'PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
		'Address = 10.0.0.2/32',
		'[Peer]',
		'__proto__ = polluted',
		'PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
		'Endpoint = 1.2.3.4:51820',
	].join('\n');
	const cfg = proxyTunnel.parseWireGuardConfig(ini);
	assert.equal(cfg.address, '10.0.0.2/32');
	assert.equal({}.polluted, undefined);
});

test('UnifiedHostsTable.toRecord uses null-prototype object and preserves __proto__', () => {
	const map = new localNetwork.UnifiedHostsTable();
	map.set('__proto__', '127.0.0.1');
	map.set('app.local', '127.0.0.2');
	const rec = map.toRecord();
	assert.equal(Object.getPrototypeOf(rec), null);
	assert.equal(rec['__proto__'], '127.0.0.1');
	assert.equal(rec['app.local'], '127.0.0.2');
});

test('controller extensions file and theme image maps use Object.create(null)', () => {
	const src = readFileSync('src/controller/extensions.ts', 'utf8');
	assert.match(
		src,
		/const files: Record<string, ArrayBuffer> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const images: ThemeInfo\['theme'\]\['images'\] = Object\.create\(null\);/,
	);
});
