import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('DirectXMLHttpRequest uses null-prototype header maps', () => {
	const src = fs.readFileSync('src/direct/shim.ts', 'utf8');
	assert.match(
		src,
		/private reqHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/private respHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(src, /this\.reqHeaders = Object\.create\(null\);/);
	assert.match(
		src,
		/const hdrs: Record<string, string> = Object\.create\(null\);/,
	);
});

test('extensions alarms.create single-reads options and guards non-finite values', () => {
	const src = fs.readFileSync('src/extensions/runtime/api.ts', 'utf8');
	assert.match(
		src,
		/const safeWhen = Number\.isFinite\(when\) \? when : Date\.now\(\);/,
	);
	assert.match(
		src,
		/Number\.isFinite\(periodInMinutes\) &&\s*periodInMinutes > 0/,
	);
	assert.match(src, /const optWhen = options\.when;/);
	assert.match(src, /const optDelay = options\.delayInMinutes;/);
	assert.match(src, /const optPeriod = options\.periodInMinutes;/);
});
