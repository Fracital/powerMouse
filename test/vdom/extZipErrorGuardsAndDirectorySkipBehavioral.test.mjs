import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { readZip } from './src/extensions/zip.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const enc = new TextEncoder();

function buildZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const e of entries) {
		const nameBytes = enc.encode(e.name);
		const data = e.data ?? new Uint8Array(0);
		const local = new Uint8Array(30 + nameBytes.length + data.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(data, 30 + nameBytes.length);
		locals.push(local);

		const cd = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(cd.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(8, e.flags ?? 0, true);
		cv.setUint16(10, e.method ?? 0, true);
		cv.setUint32(20, e.compressedSize ?? data.length, true);
		cv.setUint32(24, e.size ?? data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		cd.set(nameBytes, 46);
		centrals.push(cd);
		offset += local.length;
	}
	const cdSize = centrals.reduce((s, b) => s + b.length, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, cdSize, true);
	ev.setUint32(16, offset, true);

	const out = new Uint8Array(offset + cdSize + 22);
	let at = 0;
	for (const p of [...locals, ...centrals, eocd]) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

test('readZip rejects short buffers, missing EOCD, ZIP64, encryption, and unsupported methods', () => {
	assert.throws(() => mod.readZip(new Uint8Array(10)), /not a zip/);
	assert.throws(() => mod.readZip(new Uint8Array(30)), /not a zip/);

	const zip64 = new Uint8Array(22);
	const ev = new DataView(zip64.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(10, 0xffff, true);
	assert.throws(() => mod.readZip(zip64), /ZIP64/);

	assert.throws(
		() => mod.readZip(buildZip([{ name: 'secret.txt', flags: 1 }])),
		/encrypted/,
	);
	assert.throws(
		() => mod.readZip(buildZip([{ name: 'bad.bin', method: 12 }])),
		/unsupported compression 12/,
	);
});

test('readZip skips directories and rejects truncated entry reads', async () => {
	const zip = buildZip([
		{ name: 'dir/' },
		{ name: 'cut.txt', data: enc.encode('ab'), compressedSize: 999 },
	]);
	const entries = mod.readZip(zip);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, 'cut.txt');
	await assert.rejects(() => entries[0].read(), /truncated/);
});
