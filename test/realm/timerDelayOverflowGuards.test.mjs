import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('realm environment, MediaRecorder, and controller history clamp timer delays to 0x7fffffff', () => {
	const envSrc = fs.readFileSync('src/realm/environment.ts', 'utf8');
	const matches = envSrc.match(
		/const safeDelay = Number\.isFinite\(delay\)\n\t\t\t\? Math\.min\(0x7fffffff, Math\.max\(0, delay\)\)\n\t\t\t: 0;/g,
	);
	assert.equal(matches?.length, 2);

	const audioSrc = fs.readFileSync('src/realm/mdnWebAudioRtc.ts', 'utf8');
	assert.ok(
		audioSrc.includes(
			'Math.min(0x7fffffff, Math.max(1, Math.floor(timeslice)))',
		),
	);

	const historySrc = fs.readFileSync('src/controller/history.ts', 'utf8');
	assert.ok(
		historySrc.includes(
			'Number.isFinite(ms) ? Math.min(0x7fffffff, Math.max(0, ms)) : 0',
		),
	);
});
