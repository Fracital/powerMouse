import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w464-beh-'));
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

test('VirtualAudioScheduledSourceNode enforces start/stop guards and fires ended once', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 8000);
		const node = new mod.VirtualAudioScheduledSourceNode(ctx, null);

		assert.equal(node.numberOfInputs, 0);
		assert.equal(node.numberOfOutputs, 1);

		assert.throws(
			() => node.stop(0),
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(() => node.start(-0.1), RangeError);
		assert.throws(() => node.start(NaN), RangeError);
		assert.throws(() => node.start(Infinity), RangeError);

		let ended = 0;
		node.onended = () => {
			ended += 1;
		};

		node.start(0.1);
		assert.throws(
			() => node.start(0.2),
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(() => node.stop(-1), RangeError);
		assert.throws(() => node.stop(NaN), RangeError);
		assert.throws(() => node.stop(Infinity), RangeError);

		node.stop(0.5);
		node._notifyRenderEnd(0.4);
		assert.equal(ended, 0);

		node._notifyRenderEnd(0.5);
		assert.equal(ended, 1);

		node._notifyRenderEnd(1.0);
		assert.equal(ended, 1);
	} finally {
		await cleanup();
	}
});
