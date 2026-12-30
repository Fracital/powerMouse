import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('extensions alarms and RTC TURN refresh clamp setTimeout delays to 0x7fffffff', () => {
	const apiSrc = fs.readFileSync('src/extensions/runtime/api.ts', 'utf8');
	assert.match(apiSrc, /Math\.min\(delay, 0x7fffffff\)/);
	assert.match(
		apiSrc,
		/Math\.min\(Math\.max\(0, safeWhen - Date\.now\(\)\), 0x7fffffff\)/,
	);

	const turnSrc = fs.readFileSync('src/rtc/turn.ts', 'utf8');
	assert.match(
		turnSrc,
		/Math\.min\(Math\.max\(seconds - 60, 30\) \* 1000, 0x7fffffff\)/,
	);
});
