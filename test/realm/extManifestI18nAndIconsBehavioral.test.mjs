import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadManifest() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/extensions/manifest.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('parseLooseJson, parseManifest, localeChain, and pickIcon handle valid and invalid inputs', async () => {
	const { parseLooseJson, parseManifest, localeChain, pickIcon } =
		await loadManifest();

	const parsed = parseLooseJson(
		'\ufeff{\n// line comment\n"url": "https://a.test/*not comment*/", /* block */ "a": [1, 2, ], }',
	);
	assert.deepEqual(parsed, {
		url: 'https://a.test/*not comment*/',
		a: [1, 2],
	});

	const mv3 = parseManifest(
		'{"name": "Demo", "manifest_version": 3, /* ok */ }',
	);
	assert.equal(mv3.name, 'Demo');
	assert.equal(mv3.manifest_version, 3);

	assert.throws(() => parseManifest('{bad json'), /not valid JSON/);
	assert.throws(() => parseManifest('{"manifest_version": 3}'), /no "name"/);
	assert.throws(
		() => parseManifest('{"name": "Old", "manifest_version": 1}'),
		/manifest_version 1/,
	);

	assert.deepEqual(localeChain('en', 'zh-TW'), ['zh_TW', 'zh', 'en']);
	assert.deepEqual(localeChain('en', 'en'), ['en']);

	assert.equal(pickIcon(undefined), null);
	assert.equal(pickIcon('icon.png'), 'icon.png');
	const icons = { 16: 'a.png', 48: 'b.png', 128: 'c.png' };
	assert.equal(pickIcon(icons, 32), 'b.png');
	assert.equal(pickIcon(icons, 48), 'b.png');
	assert.equal(pickIcon(icons, 256), 'c.png');
});

test('normalizeMessages, getMessage, and localize handle placeholders, escaping, and fallback', async () => {
	const { normalizeMessages, specialMessages, getMessage, localize } =
		await loadManifest();

	const primary = normalizeMessages({
		Greet: {
			message: 'Hi $USER$! Cost $$!',
			placeholders: { user: { content: '$1' } },
		},
	});
	const fallback = normalizeMessages({
		only_base: { message: 'Base text' },
	});
	const special = specialMessages('ext-id', 'en_US');

	assert.equal(
		getMessage([primary, fallback], 'greet', 'Ada', special),
		'Hi Ada! Cost $!',
	);
	assert.equal(
		getMessage([primary, fallback], 'ONLY_BASE', undefined, special),
		'Base text',
	);
	assert.equal(getMessage([primary], 'missing', undefined, special), '');
	assert.equal(
		getMessage([primary], '@@extension_id', undefined, special),
		'ext-id',
	);
	assert.equal(getMessage([primary], '@@unknown', undefined, special), '');

	assert.equal(
		localize('Label: __MSG_only_base__ / __MSG_missing__', [fallback], special),
		'Label: Base text / __MSG_missing__',
	);
});
