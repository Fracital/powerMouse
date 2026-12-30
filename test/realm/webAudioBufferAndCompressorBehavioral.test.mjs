import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w335-beh-'));
	const audioOut = path.join(dir, 'audio.mjs');
	const idbOut = path.join(dir, 'idb.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: audioOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
	]);
	const [audio, idb] = await Promise.all([
		import(pathToFileURL(audioOut).href),
		import(pathToFileURL(idbOut).href),
	]);
	return {
		audio,
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function reqPromise(req) {
	return new Promise((resolve, reject) => {
		req.addEventListener('success', () => resolve(req.result));
		req.addEventListener('error', () => reject(req.error));
	});
}

test('VirtualAudioBuffer copyToChannel/copyFromChannel enforce channel bounds and offsets', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const buf = new audio.VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 8,
			sampleRate: 44100,
		});
		const src = new Float32Array([0.1, 0.2, 0.3, 0.4]);
		buf.copyToChannel(src, 0, 2);
		const dst = new Float32Array(4);
		buf.copyFromChannel(dst, 0, 2);
		assert.deepEqual(
			Array.from(dst, (v) => Number(v.toFixed(4))),
			[0.1, 0.2, 0.3, 0.4],
		);

		assert.throws(
			() => buf.copyToChannel(src, 5, 0),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => buf.copyFromChannel(dst, -1, 0),
			(err) => err && err.name === 'IndexSizeError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualStereoPannerNode and VirtualBiquadFilterNode render OscillatorNode finitely', async () => {
	const { audio, cleanup } = await loadModules();
	try {
		const ctx = new audio.VirtualOfflineAudioContext(2, 128, 44100);
		const osc = ctx.createOscillator();
		osc.type = 'sawtooth';
		osc.frequency.value = 220;
		const panner = ctx.createStereoPanner();
		panner.pan.value = -0.5;
		const filter = ctx.createBiquadFilter();
		filter.type = 'highpass';
		filter.frequency.value = 300;
		const analyser = ctx.createAnalyser();
		assert.throws(
			() => {
				analyser.fftSize = 100;
			},
			(err) => err && err.name === 'IndexSizeError',
		);
		osc.connect(filter);
		filter.connect(panner);
		panner.connect(analyser);
		analyser.connect(ctx.destination);
		osc.start(0);

		const rendered = await ctx.startRendering();
		const ch0 = rendered.getChannelData(0);
		const ch1 = rendered.getChannelData(1);
		assert.equal(ch0.length, 128);
		assert.equal(ch1.length, 128);
		for (let i = 0; i < ch0.length; i++) {
			assert.equal(Number.isFinite(ch0[i]), true, `ch0[${i}] not finite`);
			assert.equal(Number.isFinite(ch1[i]), true, `ch1[${i}] not finite`);
		}
		const freq = new Uint8Array(analyser.frequencyBinCount);
		analyser.getByteFrequencyData(freq);
		assert.equal(freq.length, analyser.frequencyBinCount);
	} finally {
		await cleanup();
	}
});

test('VirtualIDBDatabase deleteObjectStore guards and deleteDatabase removes DB', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const factory = new idb.VirtualIDBFactory('https://app.example');
		const open1 = factory.open('appdb', 1);
		open1.addEventListener('upgradeneeded', () => {
			const db = open1.result;
			db.createObjectStore('keep');
			db.createObjectStore('drop');
		});
		const db1 = await reqPromise(open1);

		assert.throws(
			() => db1.deleteObjectStore('drop'),
			(err) => err && err.name === 'InvalidStateError',
		);
		db1.close();

		const open2 = factory.open('appdb', 2);
		open2.addEventListener('upgradeneeded', () => {
			const db = open2.result;
			assert.throws(
				() => db.deleteObjectStore('missing'),
				(err) => err && err.name === 'NotFoundError',
			);
			db.deleteObjectStore('drop');
		});
		const db2 = await reqPromise(open2);
		assert.equal(db2.objectStoreNames.contains('keep'), true);
		assert.equal(db2.objectStoreNames.contains('drop'), false);
		db2.close();

		await reqPromise(factory.deleteDatabase('appdb'));
		const list = await factory.databases();
		assert.deepEqual(list, []);
	} finally {
		await cleanup();
	}
});
