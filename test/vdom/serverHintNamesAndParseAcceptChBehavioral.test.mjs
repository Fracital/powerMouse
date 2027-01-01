import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/hintNames.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	HINT_FEATURES,
	isHintName,
	isSentByDefault,
	isEnabledForAll,
	parseAcceptCH,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#hint-names-w772`
);

test('isHintName, default hints, and feature names handle known hints and Object.prototype keys', () => {
	assert.equal(isHintName('sec-ch-ua'), true);
	assert.equal(isHintName('device-memory'), true);
	assert.equal(isHintName('sec-ch-width'), true);
	assert.equal(isHintName('Sec-CH-UA'), false);
	assert.equal(isHintName('unknown-hint'), false);
	assert.equal(isHintName('toString'), false);
	assert.equal(isHintName('constructor'), false);
	assert.equal(isHintName('__proto__'), false);

	assert.equal(HINT_FEATURES['sec-ch-ua-arch'], 'ch-ua-arch');
	assert.equal(HINT_FEATURES['device-memory'], 'ch-device-memory');
	assert.equal(isSentByDefault('sec-ch-ua'), true);
	assert.equal(isSentByDefault('sec-ch-ua-arch'), false);
	assert.equal(isEnabledForAll('ch-save-data'), true);
	assert.equal(isEnabledForAll('ch-dpr'), false);
});

test('parseAcceptCH parses structured token lists, skips unknowns, deduplicates, and rejects invalid items', () => {
	assert.deepEqual(parseAcceptCH(''), []);
	assert.deepEqual(parseAcceptCH('   \t  '), []);
	assert.deepEqual(
		parseAcceptCH(
			'Sec-CH-UA-Arch, unknown-hint, dpr;v=1, sec-ch-ua-arch, save-data',
		),
		['sec-ch-ua-arch', 'dpr', 'save-data'],
	);
	assert.deepEqual(parseAcceptCH('not-a-hint, also-unknown'), []);
	assert.equal(parseAcceptCH('sec-ch-ua, "quoted"'), null);
	assert.equal(parseAcceptCH('sec-ch-ua, '), null);
	assert.equal(parseAcceptCH('123bad'), null);
	assert.equal(parseAcceptCH('sec-ch-ua bad'), null);
});
