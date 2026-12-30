import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-sc-pipe-audio-'));
	const scOut = path.join(dir, 'sc.mjs');
	const audioOut = path.join(dir, 'audio.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: audioOut,
			logLevel: 'silent',
		}),
	]);
	const [sc, audio] = await Promise.all([
		import(pathToFileURL(scOut).href),
		import(pathToFileURL(audioOut).href),
	]);
	return {
		sc,
		audio,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualReadableStream.pipeTo transfers chunks and respects already-aborted AbortSignal', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const collected = [];
		const src = new sc.VirtualReadableStream({
			start(c) {
				c.enqueue('x');
				c.enqueue('y');
				c.close();
			},
		});
		const dst = new sc.VirtualWritableStream({
			write(chunk) {
				collected.push(chunk);
			},
		});
		await src.pipeTo(dst);
		assert.deepEqual(collected, ['x', 'y']);

		// Already-aborted signal must reject immediately without writing chunks
		const written = [];
		let cancelled = false;
		const src2 = new sc.VirtualReadableStream({
			start(c) {
				c.enqueue('never');
			},
			cancel() {
				cancelled = true;
			},
		});
		const dst2 = new sc.VirtualWritableStream({
			write(chunk) {
				written.push(chunk);
			},
		});
		const ac = new AbortController();
		ac.abort(new Error('pipe-stop'));
		await assert.rejects(
			() => src2.pipeTo(dst2, { signal: ac.signal }),
			(err) => err instanceof Error && err.message === 'pipe-stop',
		);
		assert.deepEqual(written, []);
		assert.equal(cancelled, true);
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto rejects unsupported digest/algorithm and supports AES-GCM round-trip', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const subtle = new sc.VirtualSubtleCrypto();
		const data = new TextEncoder().encode('secret payload');
		await assert.rejects(() => subtle.digest('SHA-999', data));

		const aesKey = await subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const iv = new Uint8Array(12);
		iv[0] = 7;
		const cipher = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, data);
		const plain = await subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipher);
		assert.deepEqual(new Uint8Array(plain), data);

		// Wrong IV must fail authentication
		const badIv = new Uint8Array(12);
		badIv[0] = 8;
		await assert.rejects(() =>
			subtle.decrypt({ name: 'AES-GCM', iv: badIv }, aesKey, cipher),
		);
	} finally {
		await cleanup();
	}
});

test('VirtualOfflineAudioContext GainNode scales AudioBufferSourceNode output cleanly', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const ctx = new audio.VirtualOfflineAudioContext(1, 64, 44100);
		const buf = ctx.createBuffer(1, 64, 44100);
		buf.getChannelData(0).fill(1.0);

		const src = ctx.createBufferSource();
		src.buffer = buf;
		const gain = ctx.createGain();
		gain.gain.value = 0.25;

		src.connect(gain);
		gain.connect(ctx.destination);
		src.start(0);

		const out = await ctx.startRendering();
		const ch = out.getChannelData(0);
		assert.equal(ch.length, 64);
		assert.ok(Math.abs(ch[0] - 0.25) < 1e-6);
		assert.ok(Math.abs(ch[63] - 0.25) < 1e-6);
	} finally {
		await cleanup();
	}
});
