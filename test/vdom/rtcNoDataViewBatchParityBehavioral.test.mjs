import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRecords() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/records.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('encodeFrame matches DataView layout with empty rid and SVC metadata', async () => {
	const { encodeFrame, FLAG_DESCRIBED } = await loadRecords();
	const payload = new Uint8Array([1, 2, 3, 4]);
	const frameNoRid = {
		media: 1,
		pt: 96,
		flags: 0,
		level: 7,
		orientation: 2,
		colour: 0xff010203,
		time: 0x0102030405060708n,
		rid: '',
		payload,
	};
	const encoded = encodeFrame(frameNoRid, 123.7);
	const view = new DataView(
		encoded.buffer,
		encoded.byteOffset,
		encoded.byteLength,
	);
	assert.equal(encoded[0], 1);
	assert.equal(encoded[1], 96);
	assert.equal(encoded[2], 0);
	assert.equal(encoded[3], 7);
	assert.equal(encoded[4], 2);
	assert.equal(view.getUint32(5), 0xff010203);
	assert.equal(view.getUint16(9), 124);
	assert.equal(view.getBigUint64(11), 0x0102030405060708n);
	assert.equal(encoded[19], 0);
	assert.deepEqual(encoded.subarray(20), payload);

	const frameSvc = {
		...frameNoRid,
		flags: FLAG_DESCRIBED,
		rid: 'hi',
		width: 1280,
		height: 720,
		svc: {
			id: 0x1005,
			deps: [0x1004, 0x1000],
			temporal: 1,
			layers: 3,
			chain: 2,
		},
	};
	const encodedSvc = encodeFrame(frameSvc, 70000);
	const sv = new DataView(
		encodedSvc.buffer,
		encodedSvc.byteOffset,
		encodedSvc.byteLength,
	);
	assert.equal(sv.getUint16(9), 65535);
	assert.equal(encodedSvc[19], 2);
	assert.equal(encodedSvc[22], 3);
	assert.equal(encodedSvc[23], 1);
	assert.equal(sv.getUint16(24), 0x1005);
	assert.equal(encodedSvc[26], 2);
	assert.equal(encodedSvc[27], 2);
	assert.equal(encodedSvc[28], 1);
	assert.equal(encodedSvc[29], 5);
	assert.equal(sv.getUint16(30), 1280);
	assert.equal(sv.getUint16(32), 720);
	assert.deepEqual(encodedSvc.subarray(34), payload);
});

test('decodeMediaData matches DataView layout with non-zero byteOffset and SVC', async () => {
	const { decodeMediaData, FLAG_DESCRIBED } = await loadRecords();
	const rid = new TextEncoder().encode('r0');
	const payload = new Uint8Array([9, 8, 7]);
	const raw = new Uint8Array(64);
	const offset = 5;
	const buf = raw.subarray(
		offset,
		offset + 25 + rid.length + 7 + 4 + payload.length,
	);
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	buf[0] = 2;
	buf[1] = 100;
	buf[2] = 1;
	buf[3] = FLAG_DESCRIBED;
	buf[4] = 4;
	buf[5] = 1;
	view.setUint32(6, 0xaabbccdd);
	view.setBigUint64(10, 0x1122334455667788n);
	view.setUint16(18, 4321);
	buf[20] = rid.length;
	buf.set(rid, 21);
	view.setUint16(21 + rid.length, 640);
	view.setUint16(23 + rid.length, 480);
	const svcAt = 25 + rid.length;
	view.setUint32(svcAt, 99);
	buf[svcAt + 4] = 2;
	buf[svcAt + 5] = 1;
	buf[svcAt + 6] = 1;
	view.setUint32(svcAt + 7, 98);
	buf.set(payload, svcAt + 11);

	const decoded = decodeMediaData(buf);
	assert.equal(decoded.media, 2);
	assert.equal(decoded.pt, 100);
	assert.equal(decoded.colour, 0xaabbccdd);
	assert.equal(decoded.time, 0x1122334455667788n);
	assert.equal(decoded.seq, 4321);
	assert.equal(decoded.rid, 'r0');
	assert.equal(decoded.width, 640);
	assert.equal(decoded.height, 480);
	assert.deepEqual(decoded.svc, {
		id: 99,
		deps: [98],
		spatial: 2,
		temporal: 1,
	});
	assert.deepEqual(decoded.payload, payload);
});
