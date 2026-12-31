import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeMessages,
					parseManifest,
				} from './src/extensions/manifest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('parseManifest accepts MV2, MV3, and omitted version while rejecting bad JSON, missing name, and unsupported version', () => {
	assert.equal(
		mod.parseManifest(
			'\uFEFF{ /* c */ "name": "Demo", "manifest_version": 3, }',
		).name,
		'Demo',
	);
	assert.equal(
		mod.parseManifest('{"name":"V2","manifest_version":2}').name,
		'V2',
	);
	assert.equal(mod.parseManifest('{"name":"NoVer"}').name, 'NoVer');

	assert.throws(() => mod.parseManifest('{bad'), /not valid JSON/);
	assert.throws(() => mod.parseManifest('{}'), /no "name"/);
	assert.throws(() => mod.parseManifest('{"name":42}'), /no "name"/);
	assert.throws(
		() => mod.parseManifest('{"name":"Old","manifest_version":1}'),
		/manifest_version 1/,
	);
	assert.throws(
		() => mod.parseManifest('{"name":"Future","manifest_version":4}'),
		/manifest_version 4/,
	);
});

test('normalizeMessages lowercases keys and skips invalid entries', () => {
	const normalized = mod.normalizeMessages({
		Greeting: { message: 'Hello' },
		BadNum: { message: 123 },
		BadNull: null,
	});
	assert.equal(Object.getPrototypeOf(normalized), null);
	assert.deepEqual(Object.keys(normalized), ['greeting']);
	assert.equal(normalized.greeting.message, 'Hello');
	assert.deepEqual(mod.normalizeMessages(null), Object.create(null));
});
