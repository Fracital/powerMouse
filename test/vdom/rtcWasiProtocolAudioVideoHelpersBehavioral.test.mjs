import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-wasi-proto-av-entry.mjs`;
const bundle = `${outDir}rtc-wasi-proto-av.mjs`;

writeFileSync(
	entry,
	`export { wasiImports } from ${JSON.stringify(`${root}src/rtc/wasi.ts`)};
export { TRANSFORM_KEY, isReply } from ${JSON.stringify(`${root}src/rtc/protocol.ts`)};
export { levelOf, planes } from ${JSON.stringify(`${root}src/rtc/audio.ts`)};
export { colourBytes, colourSpace, videoCodec, sendable } from ${JSON.stringify(`${root}src/rtc/video.ts`)};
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

const {
	wasiImports,
	TRANSFORM_KEY,
	isReply,
	levelOf,
	planes,
	colourBytes,
	colourSpace,
	videoCodec,
	sendable,
} = await import(pathToFileURL(bundle).href);

test('wasiImports handles clocks, random_get, environ, fd stubs, and proc_exit', () => {
	const memory = new WebAssembly.Memory({ initial: 2 });
	const { wasi_snapshot_preview1: wasi } = wasiImports(() => memory);
	const view = new DataView(memory.buffer);

	// Realtime clock (0) and monotonic clock (1) return success and write 64-bit ns
	assert.equal(wasi.clock_time_get(0, 0n, 0), 0);
	assert.ok(view.getBigUint64(0, true) > 0n);
	assert.equal(wasi.clock_time_get(1, 0n, 8), 0);
	assert.ok(view.getBigUint64(8, true) >= 0n);
	assert.equal(wasi.clock_time_get(2, 0n, 16), 28); // ERRNO_INVAL

	// random_get spans across > 65536 bytes chunk boundary
	const len = 70000;
	assert.equal(wasi.random_get(64, len), 0);
	const sample = new Uint8Array(memory.buffer, 64, len);
	let nonZero = false;
	for (let i = 0; i < len; i++) {
		if (sample[i] !== 0) {
			nonZero = true;
			break;
		}
	}
	assert.equal(nonZero, true);

	// fd_write zeroes written count; close/seek/read return ERRNO_BADF (8)
	view.setUint32(24, 999, true);
	assert.equal(wasi.fd_write(1, 0, 0, 24), 0);
	assert.equal(view.getUint32(24, true), 0);
	assert.equal(wasi.fd_close(3), 8);
	assert.equal(wasi.fd_seek(3, 0n, 0, 0), 8);
	assert.equal(wasi.fd_read(3, 0, 0, 0), 8);

	// environ_sizes_get zeroes both outputs; environ_get/sched_yield succeed
	view.setUint32(28, 7, true);
	view.setUint32(32, 42, true);
	assert.equal(wasi.environ_sizes_get(28, 32), 0);
	assert.equal(view.getUint32(28, true), 0);
	assert.equal(view.getUint32(32, true), 0);
	assert.equal(wasi.environ_get(), 0);
	assert.equal(wasi.sched_yield(), 0);

	assert.throws(() => wasi.proc_exit(3), /exited with 3/);
});

test('protocol isReply and TRANSFORM_KEY distinguish replies from events', () => {
	assert.equal(TRANSFORM_KEY, '$stomp$transform');
	assert.equal(isReply({ seq: 1, ok: true, value: null }), true);
	assert.equal(
		isReply({ seq: 2, ok: false, name: 'OperationError', message: 'fail' }),
		true,
	);
	assert.equal(isReply({ ev: 'gathering', state: 'complete' }), false);
});

test('audio levelOf and planes compute dB levels and channel conversions', () => {
	assert.equal(levelOf(0, 100), 127);
	assert.equal(levelOf(1, 0), 127);
	assert.equal(levelOf(10, 1), 0);
	assert.equal(levelOf(1e-20, 1), 127);
	assert.equal(levelOf(0.01, 1), 20);

	const fakeData = (chans) => ({
		numberOfFrames: chans[0].length,
		numberOfChannels: chans.length,
		copyTo(dest, opts) {
			dest.set(chans[opts.planeIndex]);
		},
	});

	// Mono duplicated to stereo
	const stereo = planes(fakeData([new Float32Array([0.25, -0.5])]), 2);
	assert.deepEqual([...stereo], [0.25, -0.5, 0.25, -0.5]);

	// Stereo averaged to mono
	const mono = planes(
		fakeData([new Float32Array([0.2, 0.8]), new Float32Array([0.6, 0.2])]),
		1,
	);
	assert.ok(Math.abs(mono[0] - 0.4) < 1e-6);
	assert.ok(Math.abs(mono[1] - 0.5) < 1e-6);
});

test('video colourBytes/colourSpace round-trip and videoCodec/sendable validate AV1 bounds', () => {
	assert.equal(colourBytes(undefined), 0);
	assert.equal(colourSpace(0), null);
	const space = {
		primaries: 'bt709',
		transfer: 'bt709',
		matrix: 'bt709',
		fullRange: false,
	};
	const encoded = colourBytes(space);
	assert.ok(encoded > 0);
	assert.deepEqual(colourSpace(encoded), space);
	assert.equal(
		colourBytes({
			primaries: 'unknown',
			transfer: 'bt709',
			matrix: 'bt709',
			fullRange: true,
		}),
		0,
	);

	assert.equal(videoCodec({ name: 'VP8', parameters: {} }), 'vp8');
	assert.equal(
		videoCodec({ name: 'VP9', parameters: { 'profile-id': '2' } }),
		'vp09.02.10.10',
	);
	assert.equal(
		videoCodec({ name: 'VP9', parameters: { 'profile-id': '9' } }),
		null,
	);
	assert.equal(
		sendable({
			name: 'H264',
			parameters: { 'packetization-mode': '1', 'profile-level-id': '42e01f' },
		}),
		true,
	);
	assert.equal(
		sendable({
			name: 'H264',
			parameters: { 'packetization-mode': '0', 'profile-level-id': '42e01f' },
		}),
		false,
	);
	assert.equal(
		videoCodec({ name: 'AV1', parameters: { profile: '2', 'level-idx': '8' } }),
		'av01.2.08M.10',
	);
	assert.equal(
		videoCodec({ name: 'AV1', parameters: { profile: 'abc' } }),
		null,
	);
	assert.equal(
		videoCodec({ name: 'AV1', parameters: { profile: '-1' } }),
		null,
	);
	assert.equal(
		videoCodec({ name: 'AV1', parameters: { profile: '1.5' } }),
		null,
	);
	assert.equal(
		videoCodec({
			name: 'AV1',
			parameters: { profile: '0', 'level-idx': '1.5' },
		}),
		null,
	);
});
