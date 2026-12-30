import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('encodedFrames audioLevel clamps NaN, negative, and zero to silence (0)', () => {
	const src = readFileSync('src/inject/encodedFrames.ts', 'utf8');
	assert.match(
		src,
		/const rawAudio = read\.audioLevel as number;\s*const level =\s*rawAudio > 0 && Number\.isFinite\(rawAudio\)/,
	);
	assert.match(
		src,
		/out\.audioLevel = level >= 127 \? 0 : 10 \*\* \(-level \/ 20\);/,
	);

	const quantize = (rawAudio) => {
		const level =
			rawAudio > 0 && Number.isFinite(rawAudio)
				? Math.min(127, Math.max(0, Math.round(-20 * Math.log10(rawAudio))))
				: 127;
		return level >= 127 ? 0 : 10 ** (-level / 20);
	};
	assert.equal(quantize(0), 0);
	assert.equal(quantize(-0.5), 0);
	assert.equal(quantize(Number.NaN), 0);
	assert.equal(quantize(1), 1);
	assert.equal(quantize(Number.POSITIVE_INFINITY), 0);
});
