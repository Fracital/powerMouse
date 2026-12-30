import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('computeBiquadCoeffs guards non-finite gainDb before Math.pow/Math.sqrt', () => {
	const src = fs.readFileSync('src/realm/mdnWebAudioRtc.ts', 'utf8');
	assert.ok(
		src.includes(
			'const safeGainDb = Number.isFinite(gainDb) ? gainDb : 0;\n\tconst a = Math.pow(10, safeGainDb / 40);',
		),
	);
});
