import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('extensions/registry and Cookies guard invalid Date / NaN expirationDate', () => {
	const regSrc = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	assert.ok(
		regSrc.includes(
			'const parsed = Date.parse(String(cookie.expires));\n\t\t\t\t\t\treturn Number.isFinite(parsed)\n\t\t\t\t\t\t\t? { expirationDate: parsed / 1000 }\n\t\t\t\t\t\t\t: {};',
		),
	);
	assert.ok(
		regSrc.includes(
			'const date = new Date(details.expirationDate * 1000);\n\t\t\t\t\tif (Number.isFinite(date.getTime()))\n\t\t\t\t\t\tparts.push(`Expires=${date.toUTCString()}`);',
		),
	);

	const cookiesSrc = fs.readFileSync('src/server/Cookies.ts', 'utf8');
	assert.ok(
		cookiesSrc.includes(
			'const expires =\n\t\trawExpires !== undefined && Number.isFinite(rawExpires)\n\t\t\t? rawExpires\n\t\t\t: undefined;',
		),
	);
});
