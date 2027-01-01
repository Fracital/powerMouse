import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/acceptLanguage.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { acceptLanguage } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#accept-lang-w766`
);

test('acceptLanguage handles empty, single, base-lang insertion, deduplication, and frozen caching', () => {
	assert.equal(acceptLanguage(undefined), null);
	assert.equal(acceptLanguage([]), null);
	assert.equal(acceptLanguage(['', '']), null);

	assert.equal(acceptLanguage(['fr']), 'fr');
	assert.equal(acceptLanguage(['en-US']), 'en-US,en;q=0.9');
	assert.equal(acceptLanguage(['en-US', 'en']), 'en-US,en;q=0.9');
	assert.equal(
		acceptLanguage(['en-US', 'fr', 'de']),
		'en-US,en;q=0.9,fr;q=0.8,de;q=0.7',
	);
	assert.equal(
		acceptLanguage(['en-US', 'en-GB', 'en-US']),
		'en-US,en;q=0.9,en-GB;q=0.8',
	);
	assert.equal(
		acceptLanguage(['en-GB', 'fr', 'en']),
		'en-GB,fr;q=0.9,en;q=0.8',
	);

	const frozen = Object.freeze(['ja-JP', 'ko']);
	assert.equal(acceptLanguage(frozen), 'ja-JP,ja;q=0.9,ko;q=0.8');
	assert.equal(acceptLanguage(frozen), 'ja-JP,ja;q=0.9,ko;q=0.8');
});

test('acceptLanguage floors quality weights at q=0.1 across 12 languages', () => {
	const twelve = [
		'l1',
		'l2',
		'l3',
		'l4',
		'l5',
		'l6',
		'l7',
		'l8',
		'l9',
		'l10',
		'l11',
		'l12',
	];
	assert.equal(
		acceptLanguage(twelve),
		'l1,l2;q=0.9,l3;q=0.8,l4;q=0.7,l5;q=0.6,l6;q=0.5,l7;q=0.4,l8;q=0.3,l9;q=0.2,l10;q=0.1,l11;q=0.1,l12;q=0.1',
	);
});
