import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualPannerNode setters enforce finite and Web Audio range bounds', async () => {
	const mod = await loadAudioRtc();
	const ctx = new mod.VirtualAudioContext();
	const panner = new mod.VirtualPannerNode(ctx);

	assert.throws(() => {
		panner.refDistance = -1;
	}, RangeError);
	assert.throws(() => {
		panner.refDistance = NaN;
	}, TypeError);
	panner.refDistance = 0;
	assert.equal(panner.refDistance, 0);

	assert.throws(() => {
		panner.maxDistance = 0;
	}, RangeError);
	assert.throws(() => {
		panner.maxDistance = -5;
	}, RangeError);
	assert.throws(() => {
		panner.maxDistance = Infinity;
	}, TypeError);
	panner.maxDistance = 500;
	assert.equal(panner.maxDistance, 500);

	assert.throws(() => {
		panner.rolloffFactor = -0.1;
	}, RangeError);
	assert.throws(() => {
		panner.rolloffFactor = Infinity;
	}, TypeError);
	panner.rolloffFactor = 0;
	assert.equal(panner.rolloffFactor, 0);

	assert.throws(() => {
		panner.coneInnerAngle = NaN;
	}, TypeError);
	assert.throws(() => {
		panner.coneOuterAngle = -Infinity;
	}, TypeError);

	assert.throws(() => {
		panner.coneOuterGain = NaN;
	}, TypeError);
	assert.throws(
		() => {
			panner.coneOuterGain = -0.1;
		},
		(err) => err instanceof Error && err.name === 'InvalidStateError',
	);
	assert.throws(
		() => {
			panner.coneOuterGain = 1.5;
		},
		(err) => err instanceof Error && err.name === 'InvalidStateError',
	);
	panner.coneOuterGain = 1;
	assert.equal(panner.coneOuterGain, 1);
	panner.coneOuterGain = 0;
	assert.equal(panner.coneOuterGain, 0);
});
