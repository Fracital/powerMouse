import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('IFrame window.open coerces args[0] once before URL hint and native call', () => {
	const src = readFileSync(
		new URL('../../src/inject/dom/modules/IFrame.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const page = args\[0\] === undefined \? undefined : String\(args\[0\]\);\s*if \(page !== undefined\) args\[0\] = page;/,
	);
	assert.match(
		src,
		/if \(page !== undefined\) \{\s*const url = new URL\(page, moduleClient\.baseHref\);/,
	);
});
