import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getMessage,
					localize,
					normalizeMessages,
					specialMessages,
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

test('getMessage supports scalar substitutions, catalog fallback, missing placeholders, and double-dollar escapes', () => {
	const primary = mod.normalizeMessages({
		hello: {
			message: 'Hi $USER$ ($NOPE$) $2 $$',
			placeholders: {
				user: { content: '$1' },
			},
		},
	});
	const fallback = mod.normalizeMessages({
		only_fallback: { message: 'Fallback text' },
		hello: { message: 'Shadowed' },
	});
	const special = mod.specialMessages('a'.repeat(32), 'en_US');

	assert.equal(
		mod.getMessage([primary, fallback], 'HELLO', 'Ada', special),
		'Hi Ada ($NOPE$)  $',
	);
	assert.equal(
		mod.getMessage([primary, fallback], 'only_fallback', undefined, special),
		'Fallback text',
	);
	assert.equal(
		mod.getMessage([primary], '@@extension_id', undefined, special),
		'a'.repeat(32),
	);
	assert.equal(mod.getMessage([primary], '@@toString', undefined, special), '');
});

test('localize fast-paths plain strings and keeps unknown tokens intact', () => {
	const cat = mod.normalizeMessages({ app: { message: 'Demo' } });
	const special = mod.specialMessages('id1', 'en');
	assert.equal(mod.localize('plain text', [cat], special), 'plain text');
	assert.equal(
		mod.localize('__MSG_app__ / __MSG_missing__', [cat], special),
		'Demo / __MSG_missing__',
	);
});
