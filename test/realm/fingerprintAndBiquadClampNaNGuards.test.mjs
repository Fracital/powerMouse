import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('Fingerprint clampByte and mdnWebAudioRtc computeBiquadCoeffs guard NaN/Infinity', () => {
	const fpSrc = fs.readFileSync(
		'src/inject/dom/modules/Fingerprint.ts',
		'utf8',
	);
	assert.ok(
		fpSrc.includes(
			'const clampByte = (value: number): number =>\n\tNumber.isNaN(value) ? 0 : value < 0 ? 0 : value > 255 ? 255 : value;',
		),
	);

	const clampByte = (value) =>
		Number.isNaN(value) ? 0 : value < 0 ? 0 : value > 255 ? 255 : value;
	assert.equal(clampByte(Number.NaN), 0);
	assert.equal(clampByte(Number.POSITIVE_INFINITY), 255);
	assert.equal(clampByte(-3), 0);
	assert.equal(clampByte(120), 120);

	const audioSrc = fs.readFileSync('src/realm/mdnWebAudioRtc.ts', 'utf8');
	assert.ok(
		audioSrc.includes(
			'const clampedFreq = Number.isFinite(freqHz)\n\t\t? Math.max(1e-3, Math.min(nyquist - 1e-3, freqHz))\n\t\t: 1e-3;',
		),
	);
	assert.ok(
		audioSrc.includes(
			'const safeQ = Number.isFinite(q) ? Math.max(1e-4, q) : 1e-4;',
		),
	);
});
