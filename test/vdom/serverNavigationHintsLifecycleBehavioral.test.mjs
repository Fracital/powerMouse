import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/navigationHints.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { recordNavigationHint, peekNavigationHint, takeNavigationHint } =
	await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#nav-hints-w784`
	);

const makeHint = (origin, activated = true) => ({
	origin,
	activated,
	directory: '/stomp/tab1/',
	nested: false,
	own: true,
});

test('navigationHints strips fragments, peeks without consuming, and takes once', () => {
	assert.equal(peekNavigationHint('https://example.com/missing'), null);
	assert.equal(takeNavigationHint('https://example.com/missing'), null);

	recordNavigationHint(
		'https://example.com/page#section-a',
		makeHint('https://ref.example', true),
	);

	const p1 = peekNavigationHint('https://example.com/page#section-b');
	const p2 = peekNavigationHint('https://example.com/page');
	assert.equal(p1?.origin, 'https://ref.example');
	assert.equal(p1?.activated, true);
	assert.equal(p2?.origin, 'https://ref.example');

	const taken = takeNavigationHint('https://example.com/page#other');
	assert.equal(taken?.origin, 'https://ref.example');
	assert.equal(peekNavigationHint('https://example.com/page'), null);
	assert.equal(takeNavigationHint('https://example.com/page'), null);
});

test('navigationHints evicts oldest entries past 256 cap', () => {
	for (let i = 0; i < 270; i++) {
		recordNavigationHint(
			`https://example.com/cap-${i}`,
			makeHint(`https://o-${i}.example`, false),
		);
	}
	assert.equal(peekNavigationHint('https://example.com/cap-0'), null);
	assert.equal(
		takeNavigationHint('https://example.com/cap-269')?.origin,
		'https://o-269.example',
	);
});
