import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseLooseJson,
					parseManifest,
					normalizeMessages,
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

test('parseLooseJson strips BOM, comments, and trailing commas across comments without touching strings', () => {
	const raw =
		'\uFEFF{\n' +
		'  // line comment\n' +
		'  "url": "https://example.com//a, /* b */ \\"c\\",",\n' +
		'  /* block comment */\n' +
		'  "arr": [1, 2, // trailing after comment\n' +
		'  ], /* before close */\n' +
		'}';
	assert.deepEqual(mod.parseLooseJson(raw), {
		url: 'https://example.com//a, /* b */ "c",',
		arr: [1, 2],
	});
});

test('parseManifest and normalizeMessages enforce schema errors and null-prototype lowercase keys', () => {
	assert.throws(() => mod.parseManifest('{broken'), /not valid JSON/);
	assert.throws(() => mod.parseManifest('{"manifest_version":3}'), /no "name"/);
	assert.throws(
		() => mod.parseManifest('{"name":"X","manifest_version":4}'),
		/manifest_version 4/,
	);
	assert.deepEqual(mod.parseManifest('{"name":"OK","manifest_version":3,}'), {
		name: 'OK',
		manifest_version: 3,
	});

	const normalized = mod.normalizeMessages(
		JSON.parse(
			'{"Hello_World":{"message":"Hi"},"__proto__":{"message":"safe"}}',
		),
	);
	assert.equal(Object.getPrototypeOf(normalized), null);
	assert.equal(normalized.hello_world.message, 'Hi');
	assert.equal(normalized.__proto__.message, 'safe');
	assert.equal(Object.keys(mod.normalizeMessages(null)).length, 0);
});
