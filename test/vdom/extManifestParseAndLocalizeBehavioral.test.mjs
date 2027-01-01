import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadManifest() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-manifest-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'manifest.mjs');
	await esbuild.build({
		entryPoints: ['src/extensions/manifest.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('manifest parseManifest handles BOM, comments, trailing commas, and rejects bad versions/names (E1072)', async () => {
	const { mod, cleanup } = await loadManifest();
	try {
		const { parseManifest } = mod;
		const parsed = parseManifest(
			'\uFEFF{\n// line comment\n"name": "Ext", /* block */\n"manifest_version": 3,\n"icons": { "16": "a.png", },\n}',
		);
		assert.equal(parsed.name, 'Ext');
		assert.equal(parsed.manifest_version, 3);
		assert.deepEqual(parsed.icons, { 16: 'a.png' });

		assert.throws(() => parseManifest('{"manifest_version": 3}'), /no "name"/);
		assert.throws(
			() => parseManifest('{"name": "X", "manifest_version": 4}'),
			/manifest_version 4/,
		);
		assert.throws(() => parseManifest('{bad'), /not valid JSON/);
	} finally {
		cleanup();
	}
});

test('manifest i18n normalizeMessages, getMessage, localize, localeChain, and pickIcon (E1072)', async () => {
	const { mod, cleanup } = await loadManifest();
	try {
		const {
			normalizeMessages,
			localeChain,
			specialMessages,
			getMessage,
			localize,
			pickIcon,
		} = mod;

		assert.deepEqual(localeChain('en', 'fr-CA'), ['fr_CA', 'fr', 'en']);
		assert.deepEqual(localeChain('fr', 'fr-FR'), ['fr_FR', 'fr']);

		const catalog = normalizeMessages({
			Greet: {
				message: 'Hi $USER$ ($1) $$!',
				placeholders: {
					user: { content: '$2' },
				},
			},
			Title: { message: 'My Ext' },
		});
		const special = specialMessages('ext-id-123', 'en');

		assert.equal(
			getMessage([catalog], 'greet', ['ok', 'Alice'], special),
			'Hi Alice (ok) $!',
		);
		assert.equal(
			getMessage([catalog], '@@extension_id', undefined, special),
			'ext-id-123',
		);
		assert.equal(
			localize('__MSG_Title__ / __MSG_Missing__', [catalog], special),
			'My Ext / __MSG_Missing__',
		);

		assert.equal(
			pickIcon({ 16: '16.png', 48: '48.png', 128: '128.png' }, 32),
			'48.png',
		);
		assert.equal(pickIcon({ 16: '16.png', 24: '24.png' }, 64), '24.png');
		assert.equal(pickIcon('single.png', 32), 'single.png');
		assert.equal(pickIcon(undefined, 32), null);
	} finally {
		cleanup();
	}
});
