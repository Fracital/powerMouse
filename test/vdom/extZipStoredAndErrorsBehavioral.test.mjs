import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadZip() {
	const result = await esbuild.build({
		entryPoints: ['src/extensions/zip.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { readZip } = await loadZip();

function buildStoredZip(files) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const { name, data, method = 0, flags = 0 } of files) {
		const nameBytes = Buffer.from(name, 'utf8');
		const dataBytes = Buffer.from(data);

		const local = Buffer.alloc(30 + nameBytes.length + dataBytes.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(dataBytes.length, 18);
		local.writeUInt32LE(dataBytes.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		nameBytes.copy(local, 30);
		dataBytes.copy(local, 30 + nameBytes.length);
		locals.push(local);

		const central = Buffer.alloc(46 + nameBytes.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(dataBytes.length, 20);
		central.writeUInt32LE(dataBytes.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBytes.copy(central, 46);
		centrals.push(central);

		offset += local.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(files.length, 8);
	eocd.writeUInt16LE(files.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return new Uint8Array(Buffer.concat([...locals, cdBuf, eocd]));
}

describe('extensions/zip readZip', () => {
	test('reads stored multi-entry archive and skips directory entries', async () => {
		const zip = buildStoredZip([
			{ name: 'dir/', data: '' },
			{ name: 'manifest.json', data: '{"name":"demo"}' },
			{ name: 'dir/bg.js', data: 'console.log(1);' },
		]);
		const entries = readZip(zip);
		assert.deepEqual(
			entries.map((e) => e.name),
			['manifest.json', 'dir/bg.js'],
		);
		assert.equal(entries[0].method, 0);
		assert.equal(
			Buffer.from(await entries[0].read()).toString('utf8'),
			'{"name":"demo"}',
		);
		assert.equal(
			Buffer.from(await entries[1].read()).toString('utf8'),
			'console.log(1);',
		);
	});

	test('rejects invalid, truncated, encrypted, and unsupported-method archives', async () => {
		assert.throws(() => readZip(new Uint8Array(10)), /not a zip archive/);
		assert.throws(() => readZip(new Uint8Array(40)), /not a zip archive/);

		const encrypted = buildStoredZip([
			{ name: 'secret.txt', data: 'x', flags: 1 },
		]);
		assert.throws(() => readZip(encrypted), /encrypted/);

		const badMethod = buildStoredZip([
			{ name: 'file.txt', data: 'x', method: 99 },
		]);
		assert.throws(() => readZip(badMethod), /unsupported compression 99/);

		const good = buildStoredZip([{ name: 'a.txt', data: 'hello world' }]);
		// Corrupt the local file header signature so dataOffset()/read() throws.
		const corruptLocal = good.slice();
		corruptLocal[0] = 0x00;
		const [entry] = readZip(corruptLocal);
		await assert.rejects(() => entry.read(), /is corrupt/);
	});
});
