import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w466-beh-'));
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

test('VirtualAudioParam enforces rate, finiteness, range, and mutation callback rules', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const events = [];
		const param = new mod.VirtualAudioParam(5, -1, 1, 'a-rate', (info) => {
			events.push(info);
		});

		assert.equal(param.value, 1);
		assert.equal(param.automationRate, 'a-rate');

		param.automationRate = 'k-rate';
		assert.equal(param.automationRate, 'k-rate');
		assert.throws(() => {
			param.automationRate = 'bogus';
		}, TypeError);

		param.value = NaN;
		assert.equal(param.value, 1);
		assert.equal(events.length, 0);

		param.value = -99;
		assert.equal(param.value, -1);
		assert.deepEqual(events[0], { value: -1, method: 'value' });

		assert.throws(() => param.setValueAtTime(Infinity, 0), TypeError);
		assert.throws(() => param.setValueAtTime(0.5, -1), RangeError);
		assert.throws(() => param.linearRampToValueAtTime(NaN, 1), TypeError);
		assert.throws(() => param.exponentialRampToValueAtTime(0, 1), RangeError);
		assert.throws(
			() => param.exponentialRampToValueAtTime(Infinity, 1),
			RangeError,
		);
		assert.throws(() => param.setTargetAtTime(NaN, 0, 0.1), TypeError);
		assert.throws(() => param.setTargetAtTime(0.5, 0, -0.1), RangeError);
		assert.throws(() => param.setTargetAtTime(0.5, 0, Infinity), RangeError);

		const replaced = [];
		param._setOnMutate((info) => replaced.push(info));
		assert.equal(param.setTargetAtTime(0.5, 0.25, 0.1), param);
		assert.equal(events.length, 1);
		assert.deepEqual(replaced, [
			{ value: 0.5, method: 'setTargetAtTime', time: 0.25, timeConstant: 0.1 },
		]);
	} finally {
		await cleanup();
	}
});
