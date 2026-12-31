import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w478-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualOfflineAudioContext validates options, emits state/complete events, and blocks re-render', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() =>
				new mod.VirtualOfflineAudioContext({
					numberOfChannels: 0,
					length: 16,
					sampleRate: 8000,
				}),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(33, 16, 8000),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(1, 0, 8000),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(1, NaN, 8000),
			(err) => err && err.name === 'NotSupportedError',
		);

		const ctx = new mod.VirtualOfflineAudioContext({
			length: 80,
			sampleRate: 8000,
		});
		assert.equal(ctx.length, 80);
		assert.equal(ctx.sampleRate, 8000);
		assert.equal(ctx.destination.maxChannelCount, 1);
		assert.equal(ctx.state, 'suspended');

		const states = [];
		ctx.addEventListener('statechange', () => states.push(ctx.state));

		let completed = null;
		ctx.oncomplete = (ev) => {
			completed = ev;
		};

		const buf = await ctx.startRendering();
		assert.ok(buf instanceof mod.VirtualAudioBuffer);
		assert.equal(buf.numberOfChannels, 1);
		assert.equal(buf.length, 80);
		assert.equal(ctx.currentTime, 80 / 8000);
		assert.equal(ctx.state, 'closed');
		assert.deepEqual(states, ['running', 'closed']);
		assert.equal(completed?.type, 'complete');
		assert.equal(completed?.renderedBuffer, buf);

		await assert.rejects(
			() => ctx.startRendering(),
			(err) => err && err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
