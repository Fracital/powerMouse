import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-frame-media-entry.mjs`;
const bundle = `${outDir}rtc-frame-media.mjs`;

writeFileSync(
	entry,
	`export { encodeFrame, decodeMediaData, FLAG_DESCRIBED, FLAG_KEYFRAME } from ${JSON.stringify(`${root}src/rtc/records.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { encodeFrame, decodeMediaData, FLAG_DESCRIBED, FLAG_KEYFRAME } =
	await import(pathToFileURL(bundle).href);

test('encodeFrame clamps age/chain/deps and clears FLAG_DESCRIBED without svc', () => {
	const payload = new Uint8Array([1, 2, 3]);
	const bare = encodeFrame(
		{
			media: 1,
			pt: 96,
			flags: FLAG_KEYFRAME | FLAG_DESCRIBED,
			level: 2,
			orientation: 0,
			time: 1000n,
			rid: 'q',
			payload,
		},
		-50,
	);
	const bareView = new DataView(bare.buffer);
	assert.equal(bare[0], 1);
	assert.equal(bare[1], 96);
	assert.equal(bare[2], FLAG_KEYFRAME);
	assert.equal(bareView.getUint16(9), 0); // negative age clamped to 0
	assert.equal(bareView.getBigUint64(11), 1000n);
	assert.equal(bare[19], 1);
	assert.equal(bare[20], 'q'.charCodeAt(0));
	assert.deepEqual(Array.from(bare.subarray(21)), [1, 2, 3]);

	const svc = encodeFrame(
		{
			media: 1,
			pt: 96,
			flags: FLAG_KEYFRAME | FLAG_DESCRIBED,
			level: 0,
			orientation: 0,
			time: 2000n,
			rid: '',
			width: 640,
			height: 360,
			svc: {
				id: 1000,
				deps: [999, 500],
				spatial: 0,
				temporal: 1,
				layers: 2,
				chain: 999,
			},
			payload,
		},
		99999,
	);
	const svcView = new DataView(svc.buffer);
	assert.equal(svcView.getUint16(9), 65535); // huge age clamped to 65535
	assert.equal(svc[20], 2); // layers
	assert.equal(svc[21], 1); // temporal
	assert.equal(svcView.getUint16(22), 1000); // id
	assert.equal(svc[24], 255); // chain clamped to 255
	assert.equal(svc[25], 2); // dep count
	assert.equal(svc[26], 1); // 1000 - 999
	assert.equal(svc[27], 255); // 1000 - 500 clamped to 255
	assert.equal(svcView.getUint16(28), 640);
	assert.equal(svcView.getUint16(30), 360);
	assert.deepEqual(Array.from(svc.subarray(32)), [1, 2, 3]);
});

test('decodeMediaData decodes plain and SVC-described frames and handles unknown codec byte', () => {
	// 25 header + 2 rid + 7 svc + 8 (2 deps) + 3 payload = 45 bytes
	const buf = new Uint8Array(45);
	const view = new DataView(buf.buffer);
	buf[0] = 1; // media
	buf[1] = 96; // pt
	buf[2] = 250; // unknown codec -> ''
	buf[3] = FLAG_KEYFRAME | FLAG_DESCRIBED;
	buf[4] = 3; // level
	buf[5] = 1; // orientation
	view.setUint32(6, 0x0a0b0c0d);
	view.setBigUint64(10, 48000n);
	view.setUint16(18, 777);
	buf[20] = 2; // ridLen
	buf[21] = 'h'.charCodeAt(0);
	buf[22] = 'i'.charCodeAt(0);
	view.setUint16(23, 1280);
	view.setUint16(25, 720);
	view.setUint32(27, 42); // svc id
	buf[31] = 1; // spatial
	buf[32] = 2; // temporal
	buf[33] = 2; // depCount
	view.setUint32(34, 40);
	view.setUint32(38, 41);
	buf.set([9, 8, 7], 42);

	const decoded = decodeMediaData(buf);
	assert.equal(decoded.media, 1);
	assert.equal(decoded.pt, 96);
	assert.equal(decoded.codec, '');
	assert.equal(decoded.colour, 0x0a0b0c0d);
	assert.equal(decoded.time, 48000n);
	assert.equal(decoded.seq, 777);
	assert.equal(decoded.rid, 'hi');
	assert.equal(decoded.width, 1280);
	assert.equal(decoded.height, 720);
	assert.deepEqual(decoded.svc, {
		id: 42,
		deps: [40, 41],
		spatial: 1,
		temporal: 2,
	});
	assert.deepEqual(Array.from(decoded.payload), [9, 8, 7]);
});
