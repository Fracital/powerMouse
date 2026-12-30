import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-idb-audio-beh-'));
	const idbOut = path.join(dir, 'idb.mjs');
	const audioOut = path.join(dir, 'audio.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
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
	const [idb, audio] = await Promise.all([
		import(pathToFileURL(idbOut).href),
		import(pathToFileURL(audioOut).href),
	]);
	return {
		idb,
		audio,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualIDBKeyRange and compareIDBKeys enforce spec ordering and DataError bounds', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const { VirtualIDBKeyRange, compareIDBKeys } = idb;
		// Spec order: number < Date < string < binary < array
		assert.equal(compareIDBKeys(1, new Date(0)), -1);
		assert.equal(compareIDBKeys(new Date(0), 'a'), -1);
		assert.equal(compareIDBKeys('a', new Uint8Array([1])), -1);
		assert.equal(compareIDBKeys(new Uint8Array([1]), [1]), -1);
		assert.equal(compareIDBKeys(-Infinity, Infinity), -1);
		assert.equal(compareIDBKeys(0, -0), 0);

		assert.throws(
			() => VirtualIDBKeyRange.only(NaN),
			(err) => err && err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.only(new Date(NaN)),
			(err) => err && err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 1),
			(err) => err && err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 5, true, false),
			(err) => err && err.name === 'DataError',
		);

		const range = VirtualIDBKeyRange.bound(1, 5, false, true);
		assert.equal(range.includes(1), true);
		assert.equal(range.includes(4), true);
		assert.equal(range.includes(5), false);
		assert.equal(range.includes(0), false);

		const lower = VirtualIDBKeyRange.lowerBound(10, true);
		assert.equal(lower.includes(10), false);
		assert.equal(lower.includes(Infinity), true);

		const upper = VirtualIDBKeyRange.upperBound(-10, false);
		assert.equal(upper.includes(-10), true);
		assert.equal(upper.includes(-Infinity), true);
	} finally {
		await cleanup();
	}
});

test('VirtualWorker msgCodec round-trips circular objects, BigInt, TypedArray, Date, RegExp, and own __proto__', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const worker = new idb.VirtualWorker('https://example.com/echo.js', {
			origin: 'https://example.com',
			scriptSource: `
				self.onmessage = function (ev) {
					var d = ev.data;
					self.postMessage({
						isSelf: d.self === d,
						big: d.big + 1n,
						firstByte: d.bytes[0],
						iso: d.date.getTime(),
						reSrc: d.re.source,
						protoVal: Object.getOwnPropertyDescriptor(d, '__proto__') ? d['__proto__'] : null,
					});
				};
			`,
		});
		const payload = {
			big: 41n,
			bytes: new Uint8Array([9, 8, 7]),
			date: new Date(1700000000000),
			re: /abc/gi,
		};
		payload.self = payload;
		Object.defineProperty(payload, '__proto__', {
			value: 'own-proto-val',
			writable: true,
			enumerable: true,
			configurable: true,
		});

		const reply = await new Promise((resolve, reject) => {
			worker.addEventListener('message', (ev) => resolve(ev.data));
			worker.addEventListener('error', (ev) => reject(ev.error ?? ev));
			worker.postMessage(payload);
		});
		assert.equal(reply.isSelf, true);
		assert.equal(reply.big, 42n);
		assert.equal(reply.firstByte, 9);
		assert.equal(reply.iso, 1700000000000);
		assert.equal(reply.reSrc, 'abc');
		assert.equal(reply.protoVal, 'own-proto-val');
		worker.terminate();
	} finally {
		await cleanup();
	}
});

test('VirtualAudioBufferSourceNode renders cleanly with NaN loopStart and Infinity loopEnd', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const ctx = new audio.VirtualOfflineAudioContext(1, 128, 44100);
		const buf = ctx.createBuffer(1, 32, 44100);
		const ch = buf.getChannelData(0);
		for (let i = 0; i < ch.length; i++) ch[i] = 0.5;

		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.loop = true;
		src.loopStart = NaN;
		src.loopEnd = Infinity;
		src.connect(ctx.destination);
		src.start(0);

		const rendered = await ctx.startRendering();
		const data = rendered.getChannelData(0);
		assert.equal(data.length, 128);
		assert.equal(Number.isFinite(data[0]), true);
		assert.equal(data[0], 0.5);
		assert.equal(data[64], 0.5);
	} finally {
		await cleanup();
	}
});
