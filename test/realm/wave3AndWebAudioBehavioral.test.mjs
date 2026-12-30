import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w3-audio-beh-'));
	const w3Out = path.join(dir, 'w3.mjs');
	const audioOut = path.join(dir, 'audio.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWave3Platform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: w3Out,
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
	const [w3, audio] = await Promise.all([
		import(pathToFileURL(w3Out).href),
		import(pathToFileURL(audioOut).href),
	]);
	return {
		w3,
		audio,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('mdnWave3Platform CompressionStream/DecompressionStream round-trip and error handling', async () => {
	const { w3, cleanup } = await loadModules();
	try {
		const payload = new TextEncoder().encode(
			'stomp compression round-trip test '.repeat(20),
		);
		const compress = new w3.VirtualCompressionStream('gzip');
		const cw = compress.writable.getWriter();
		const cr = compress.readable.getReader();
		const compressedParts = [];
		const readComp = (async () => {
			for (;;) {
				const res = await cr.read();
				if (res.done) break;
				compressedParts.push(res.value);
			}
		})();
		await cw.write(payload);
		await cw.close();
		await readComp;

		const decompress = new w3.VirtualDecompressionStream('gzip');
		const dw = decompress.writable.getWriter();
		const dr = decompress.readable.getReader();
		const outParts = [];
		const readDecomp = (async () => {
			for (;;) {
				const res = await dr.read();
				if (res.done) break;
				outParts.push(res.value);
			}
		})();
		for (const part of compressedParts) {
			await dw.write(part);
		}
		await dw.close();
		await readDecomp;

		const totalLen = outParts.reduce((acc, p) => acc + p.byteLength, 0);
		const merged = new Uint8Array(totalLen);
		let off = 0;
		for (const p of outParts) {
			merged.set(p, off);
			off += p.byteLength;
		}
		assert.deepEqual(merged, payload);

		assert.throws(
			() => new w3.VirtualCompressionStream('bogus-format'),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});

test('mdnWave3Platform VirtualNotification enforces silent+vibrate and renotify+tag invariants', async () => {
	const { w3, cleanup } = await loadModules();
	try {
		assert.throws(
			() =>
				new w3.VirtualNotification('Alert', { silent: true, vibrate: [100] }),
			TypeError,
		);
		assert.throws(
			() => new w3.VirtualNotification('Alert', { renotify: true, tag: '' }),
			TypeError,
		);
		const n = new w3.VirtualNotification('Hello', {
			dir: 'rtl',
			tag: 'sync',
			renotify: true,
			vibrate: [50, -10, NaN, 25.9],
		});
		assert.equal(n.dir, 'rtl');
		assert.deepEqual(n.vibrate, [50, 0, 0, 25]);
	} finally {
		await cleanup();
	}
});

test('mdnWebAudioRtc VirtualOscillatorNode, VirtualPeriodicWave, and VirtualBiquadFilterNode render finitely', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const ctx = new audio.VirtualOfflineAudioContext(1, 128, 44100);
		const wave = new audio.VirtualPeriodicWave(ctx, {
			real: [0, 0, 0],
			imag: [0, 1, 0.5],
		});
		const osc = ctx.createOscillator();
		osc.setPeriodicWave(wave);
		osc.frequency.value = 440;

		const filter = ctx.createBiquadFilter();
		filter.type = 'lowpass';
		filter.frequency.value = 1000;
		filter.Q.value = 0;

		osc.connect(filter);
		filter.connect(ctx.destination);
		osc.start(0);

		const rendered = await ctx.startRendering();
		const ch = rendered.getChannelData(0);
		assert.equal(ch.length, 128);
		let nonZero = 0;
		for (let i = 0; i < ch.length; i++) {
			assert.equal(Number.isFinite(ch[i]), true, `sample ${i} not finite`);
			if (ch[i] !== 0) nonZero += 1;
		}
		assert.ok(nonZero > 0, 'expected non-zero rendered waveform');
	} finally {
		await cleanup();
	}
});

test('mdnWebAudioRtc VirtualMediaRecorder rejects start on recording state and stop on inactive', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const stream = new audio.VirtualMediaStream();
		const rec = new audio.VirtualMediaRecorder(stream);
		assert.equal(rec.state, 'inactive');
		assert.throws(
			() => rec.stop(),
			(err) => err && err.name === 'InvalidStateError',
		);
		rec.start(500);
		assert.equal(rec.state, 'recording');
		assert.throws(
			() => rec.start(500),
			(err) => err && err.name === 'InvalidStateError',
		);
		rec.stop();
		assert.equal(rec.state, 'inactive');
	} finally {
		await cleanup();
	}
});
