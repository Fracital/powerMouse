import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadBlockerInstance() {
	const outDir = join(
		tmpdir(),
		`stomp-blocker-instance-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'instance.mjs');
	await esbuild.build({
		entryPoints: ['src/blocker/instance.ts'],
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

test('BlockerInstance: constants, buffer ABI call/text/bytes, memory refresh, and domain import cache', async () => {
	const { mod, cleanup } = await loadBlockerInstance();
	const OrigInstance = WebAssembly.Instance;
	let hostImport;
	let lastCall = null;
	let outLen = 0;
	const outPtr = 64;
	const mem = { buffer: new ArrayBuffer(256) };
	const exportsObj = {
		memory: mem,
		a(len) {
			return len > 0 ? 16 : 0;
		},
		b() {
			return 128;
		},
		p() {
			return outPtr;
		},
		n() {
			return outLen;
		},
		r(ptr, len, flags) {
			const bytes = new Uint8Array(mem.buffer).slice(ptr, ptr + len);
			lastCall = { ptr, len, flags, bytes };
			return flags & 0xff;
		},
	};
	WebAssembly.Instance = function FakeInstance(_module, imports) {
		hostImport = imports.e.r;
		this.exports = exportsObj;
	};
	try {
		assert.equal(mod.OP.addList, 1);
		assert.equal(mod.OP.check, 5);
		assert.equal(mod.OP.drop, 9);
		assert.equal(mod.FLAG_TRUSTED, 1 << 8);
		assert.equal(mod.FLAG_HOSTS, 1 << 9);
		assert.equal(mod.STATUS_NO_ENGINE, 1);
		assert.equal(mod.registrableDomain('sub.example.com'), 'example.com');

		const inst = new mod.BlockerInstance({});
		assert.equal(inst.memoryBytes, 256);

		// Empty string call skips write and returns status from r().
		assert.equal(inst.call('', mod.OP.build), mod.OP.build);
		assert.equal(lastCall.len, 0);
		assert.equal(inst.text(), '');
		assert.equal(inst.bytes().byteLength, 0);

		// Non-empty string call writes UTF-8 bytes and decodes output.
		const payload = 'hello';
		assert.equal(
			inst.call(payload, mod.OP.addList | mod.FLAG_TRUSTED),
			mod.OP.addList,
		);
		assert.equal(new TextDecoder().decode(lastCall.bytes), payload);
		assert.equal(lastCall.flags, mod.OP.addList | mod.FLAG_TRUSTED);

		const outBytes = new TextEncoder().encode('ok-out');
		new Uint8Array(mem.buffer).set(outBytes, outPtr);
		outLen = outBytes.byteLength;
		assert.equal(inst.text(), 'ok-out');
		const copied = inst.bytes();
		assert.deepEqual(copied, outBytes);
		// Returned Uint8Array is a copy, not a view of linear memory.
		new Uint8Array(mem.buffer)[outPtr] = 0;
		assert.equal(copied[0], outBytes[0]);

		// Replacing memory.buffer refreshes cached view.
		mem.buffer = new ArrayBuffer(512);
		assert.equal(inst.memoryBytes, 512);
		const bin = new Uint8Array([1, 2, 3, 4]);
		inst.call(bin, mod.OP.load);
		assert.deepEqual(lastCall.bytes, bin);

		// Host import e.r: kind != 1 returns -1.
		assert.equal(hostImport(2, 0, 4), -1);

		// Host import e.r: writes eTLD+1 into exports.b() and returns length.
		const writeHost = (host) => {
			const encoded = new TextEncoder().encode(host);
			new Uint8Array(mem.buffer).set(encoded, 0);
			return hostImport(1, 0, encoded.byteLength);
		};
		const dLen = writeHost('a.b.example.com');
		assert.equal(dLen, 'example.com'.length);
		assert.equal(
			new TextDecoder().decode(new Uint8Array(mem.buffer, 128, dLen)),
			'example.com',
		);
		// Second call hits cache.
		assert.equal(writeHost('a.b.example.com'), 'example.com'.length);
		// Unregistrable host returns -1.
		assert.equal(writeHost('localhost'), -1);

		// Exceeding DOMAIN_CACHE_LIMIT (512) evicts a quarter without throwing.
		for (let i = 0; i < 520; i++) {
			assert.equal(writeHost(`sub.example${i}.com`), `example${i}.com`.length);
		}
	} finally {
		WebAssembly.Instance = OrigInstance;
		cleanup();
	}
});
