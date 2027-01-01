import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const src = fs.readFileSync(path.resolve('src/vdom/VirtualDOM.ts'), 'utf8');
const start = src.indexOf('function isDisplayNone(');
const end = src.indexOf('\nconst CAMEL_TO_KEBAB_CACHE_MAX =');
assert.ok(start >= 0 && end > start, 'isDisplayNone not found');
assert.equal(
	src.split('isDisplayNone(').length - 1,
	5,
	'expected definition plus 4 call sites',
);

const built = esbuild.transformSync(
	`${src.slice(start, end)}\nexport { isDisplayNone };`,
	{ loader: 'ts', target: 'es2022' },
);
const { isDisplayNone } = await import(
	`data:text/javascript;base64,${Buffer.from(built.code).toString('base64')}`
);

test('isDisplayNone matches trim().toLowerCase() === "none" across edge cases', () => {
	const cases = [
		'',
		' ',
		'no',
		'non',
		'none',
		'NONE',
		'NoNe',
		' none ',
		'\tNONE\n',
		'\fnone\r',
		'block',
		'flex',
		'inline-block',
		'none1',
		'xnone',
		'\u016eone',
	];
	for (const input of cases) {
		assert.equal(
			isDisplayNone(input),
			input.trim().toLowerCase() === 'none',
			JSON.stringify(input),
		);
	}
});
