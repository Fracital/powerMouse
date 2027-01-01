import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

test('build.js stubs crypto-js and sivCodec inside worker lightLibrary for injectWorker', () => {
	const buildSrc = readFileSync('build.js', 'utf8');
	assert.ok(
		buildSrc.includes(
			'async function lightLibrary(worker, define, stubbed = false)',
		),
	);
	assert.ok(
		buildSrc.includes(
			'const stubbed = pluginBuild.initialOptions.alias === stubCrypto;',
		),
	);
	assert.ok(buildSrc.includes('...(stubbed ? [stubSIV] : [requiredDefaults])'));

	const distWorker = 'dist/injectWorker.js';
	if (existsSync(distWorker)) {
		const code = readFileSync(distWorker, 'utf8');
		assert.equal(
			(code.match(/EvpKDF/g) ?? []).length,
			0,
			'expected injectWorker.js to contain no crypto-js EvpKDF',
		);
	}
});
