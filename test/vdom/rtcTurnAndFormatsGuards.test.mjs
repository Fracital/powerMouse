import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const turnSource = fs.readFileSync('src/rtc/turn.ts', 'utf8');
const formatsSource = fs.readFileSync('src/rtc/formats.ts', 'utf8');

test('rtc turn refresh timer clamps lifetime delay to 32-bit signed int', () => {
	assert.ok(
		turnSource.includes(
			'const delayMs = Math.min(0x7fffffff, Math.max(seconds - 60, 30) * 1000);',
		),
		'expected 32-bit setTimeout clamp on TURN refresh delay',
	);
});

test('rtc formats parsePayloads guards finite non-negative clock and positive channels', () => {
	assert.ok(
		formatsSource.includes(
			'clock: Number.isFinite(rawClock) && rawClock >= 0 ? rawClock : 0,',
		) &&
			formatsSource.includes(
				'Number.isFinite(rawChannels) && rawChannels > 0 ? rawChannels : 1,',
			),
		'expected finite bounds on clock and channels in parsePayloads()',
	);
});
