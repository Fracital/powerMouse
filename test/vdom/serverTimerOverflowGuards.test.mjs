import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('server rewrites XHR timeout and serviceWorker registration wait guard overflow and negative delays', () => {
	const rewritesSrc = fs.readFileSync('src/server/rewrites.ts', 'utf8');
	assert.ok(
		rewritesSrc.includes(
			'const timeout =\n\t\t\tNumber.isFinite(rawTimeout) && rawTimeout > 0\n\t\t\t\t? Math.min(rawTimeout, 0x7fffffff)\n\t\t\t\t: 0;',
		),
	);

	const swSrc = fs.readFileSync('src/server/serviceWorker.ts', 'utf8');
	assert.ok(
		swSrc.includes(
			'const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));',
		),
	);
});
