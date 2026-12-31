import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w410-beh-'));
	const out = path.join(dir, 'audio.mjs');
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

test('VirtualAudioParam handles clamping, automationRate, and scheduled ramps', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const mutations = [];
		const param = new mod.VirtualAudioParam(0.5, 0, 1, 'a-rate', (m) =>
			mutations.push(m.method),
		);
		assert.equal(param.value, 0.5);
		param.value = 2.5;
		assert.equal(param.value, 1);
		param.value = -5;
		assert.equal(param.value, 0);
		param.value = Number.NaN;
		assert.equal(param.value, 0);

		assert.throws(() => {
			param.automationRate = 'x-rate';
		}, TypeError);
		param.automationRate = 'k-rate';
		assert.equal(param.automationRate, 'k-rate');

		param.setValueAtTime(0, 0);
		param.linearRampToValueAtTime(1, 2);
		assert.ok(Math.abs(param._getValueAtTime(0) - 0) < 1e-6);
		assert.ok(Math.abs(param._getValueAtTime(1) - 0.5) < 1e-6);
		assert.ok(Math.abs(param._getValueAtTime(2) - 1) < 1e-6);

		param.cancelScheduledValues(1);
		param.setValueAtTime(0.25, 1);
		param.setValueCurveAtTime([0, 0.5, 1], 2, 2);
		assert.ok(Math.abs(param._getValueAtTime(1.5) - 0.25) < 1e-6);
		assert.ok(Math.abs(param._getValueAtTime(3) - 0.5) < 1e-6);
		assert.ok(Math.abs(param._getValueAtTime(4) - 1) < 1e-6);

		assert.ok(mutations.includes('value'));
		assert.ok(mutations.includes('setValueAtTime'));
		assert.ok(mutations.includes('linearRampToValueAtTime'));
	} finally {
		await cleanup();
	}
});

test('VirtualAudioParam rejects invalid arguments on scheduling methods', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const param = new mod.VirtualAudioParam(1, 0, 10);
		assert.throws(() => param.setValueAtTime(Number.NaN, 0), TypeError);
		assert.throws(() => param.setValueAtTime(1, -1), RangeError);
		assert.throws(
			() => param.linearRampToValueAtTime(Number.POSITIVE_INFINITY, 1),
			TypeError,
		);
		assert.throws(() => param.exponentialRampToValueAtTime(0, 1), RangeError);
		assert.throws(
			() => param.setValueCurveAtTime([1], 0, 1),
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
