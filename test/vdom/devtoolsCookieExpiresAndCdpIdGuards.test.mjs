import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const netSource = fs.readFileSync(
	'src/devtools/domains/networkRuntime.ts',
	'utf8',
);
const bridgeSource = fs.readFileSync('src/devtools/CDPBridge.ts', 'utf8');

test('devtools networkRuntime Storage cookie expires checks Number.isFinite', () => {
	const matches =
		netSource.match(/Number\.isFinite\(rawCookie\.expires\)/g) ?? [];
	assert.equal(
		matches.length,
		2,
		`expected 2 finite expires guards in networkRuntime.ts, got ${matches.length}`,
	);
});

test('devtools CDPBridge dispatch rejects non-finite numeric request ids', () => {
	assert.ok(
		bridgeSource.includes(
			"(typeof request.id !== 'number' || !Number.isFinite(request.id))",
		) &&
			bridgeSource.includes(
				"typeof request.id === 'number' && Number.isFinite(request.id)",
			),
		'expected finite numeric request.id guard in CDPBridge.dispatch()',
	);
});
