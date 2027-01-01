import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { wasiImports } = await loadModule('src/rtc/wasi.ts');

describe('src/rtc/wasi wasiImports', () => {
	test('clock_time_get handles realtime, monotonic, and invalid clock ids', () => {
		const memory = new WebAssembly.Memory({ initial: 2 });
		const wasi = wasiImports(() => memory).wasi_snapshot_preview1;
		const beforeMs = BigInt(Date.now());
		assert.equal(wasi.clock_time_get(0, 0n, 0), 0);
		const afterMs = BigInt(Date.now());
		const view = new DataView(memory.buffer);
		const realtimeNs = view.getBigUint64(0, true);
		assert.ok(realtimeNs >= (beforeMs - 1n) * 1000000n);
		assert.ok(realtimeNs <= (afterMs + 1n) * 1000000n);

		assert.equal(wasi.clock_time_get(1, 0n, 8), 0);
		const monoNs = view.getBigUint64(8, true);
		assert.ok(monoNs > 0n);

		view.setBigUint64(16, 0x123456789abcdef0n, true);
		assert.equal(wasi.clock_time_get(2, 0n, 16), 28);
		assert.equal(view.getBigUint64(16, true), 0x123456789abcdef0n);
	});

	test('random_get chunks buffers past the 65536-byte WebCrypto limit', () => {
		const memory = new WebAssembly.Memory({ initial: 2 });
		const wasi = wasiImports(() => memory).wasi_snapshot_preview1;
		const len = 70000;
		const ptr = 16;
		assert.equal(wasi.random_get(ptr, len), 0);
		const bytes = new Uint8Array(memory.buffer, ptr, len);
		let headNonZero = false;
		for (let i = 0; i < 65536; i++) {
			if (bytes[i] !== 0) {
				headNonZero = true;
				break;
			}
		}
		let tailNonZero = false;
		for (let i = 65536; i < len; i++) {
			if (bytes[i] !== 0) {
				tailNonZero = true;
				break;
			}
		}
		assert.equal(headNonZero, true);
		assert.equal(tailNonZero, true);
	});

	test('fd stubs, environ, sched_yield, proc_exit, and grown memory behave as expected', () => {
		const memory = new WebAssembly.Memory({ initial: 1 });
		const wasi = wasiImports(() => memory).wasi_snapshot_preview1;

		assert.equal(wasi.fd_read(0, 0, 0, 0), 8);
		assert.equal(wasi.fd_close(3), 8);
		assert.equal(wasi.fd_seek(3, 0n, 0, 0), 8);

		let view = new DataView(memory.buffer);
		view.setUint32(0, 99, true);
		assert.equal(wasi.fd_write(1, 0, 1, 0), 0);
		assert.equal(view.getUint32(0, true), 0);

		view.setUint32(4, 7, true);
		view.setUint32(8, 123, true);
		assert.equal(wasi.environ_sizes_get(4, 8), 0);
		assert.equal(view.getUint32(4, true), 0);
		assert.equal(view.getUint32(8, true), 0);

		assert.equal(wasi.environ_get(0, 0), 0);
		assert.equal(wasi.sched_yield(), 0);
		assert.throws(() => wasi.proc_exit(42), /the WebRTC stack exited with 42/);

		memory.grow(1);
		view = new DataView(memory.buffer);
		assert.equal(wasi.clock_time_get(0, 0n, 65536), 0);
		assert.ok(view.getBigUint64(65536, true) > 0n);
	});
});
