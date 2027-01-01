import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ch-hints-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						allowlistMatches,
						parseAllowAttribute,
						parseDelegateCH,
						parsePermissionsPolicy,
					} from './src/server/clientHints.ts';
					export {
						HINT_FEATURES,
						isEnabledForAll,
						isHintName,
						isSentByDefault,
						parseAcceptCH,
					} from './src/server/hintNames.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('hintNames identifies default hints, all-origin features, and parses Accept-CH', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.HINT_FEATURES['sec-ch-ua-mobile'], 'ch-ua-mobile');
		assert.equal(mod.isHintName('sec-ch-ua-arch'), true);
		assert.equal(mod.isHintName('x-custom'), false);
		assert.equal(mod.isSentByDefault('sec-ch-ua'), true);
		assert.equal(mod.isSentByDefault('sec-ch-ua-arch'), false);
		assert.equal(mod.isEnabledForAll('ch-ua-platform'), true);
		assert.equal(mod.isEnabledForAll('ch-ua-arch'), false);
		assert.deepEqual(mod.parseAcceptCH('Sec-CH-UA-Arch, unknown, sec-ch-dpr'), [
			'sec-ch-ua-arch',
			'sec-ch-dpr',
		]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('clientHints parses Permissions-Policy, allow attribute, delegate-ch, and matches allowlists', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.parsePermissionsPolicy(null).size, 0);
		const pp = mod.parsePermissionsPolicy(
			'ch-ua-arch=(self "https://cdn.example"), ch-dpr=*, bad',
		);
		assert.equal(pp.get('ch-dpr').all, true);
		assert.equal(pp.get('ch-ua-arch').self, true);
		assert.deepEqual(pp.get('ch-ua-arch').origins, ['https://cdn.example']);
		assert.equal(
			mod.allowlistMatches(
				pp.get('ch-ua-arch'),
				'https://app.example',
				'https://app.example',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				pp.get('ch-ua-arch'),
				'https://cdn.example',
				'https://app.example',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				pp.get('ch-ua-arch'),
				'https://evil.example',
				'https://app.example',
			),
			false,
		);

		const allow = mod.parseAllowAttribute(
			"ch-ua-arch 'src' https://sub.example; ch-dpr; ch-width 'none'; ch-rtt *",
			'https://frame.example',
		);
		assert.deepEqual(allow.get('ch-ua-arch').origins, [
			'https://frame.example',
			'https://sub.example',
		]);
		assert.deepEqual(allow.get('ch-dpr').origins, ['https://frame.example']);
		assert.deepEqual(allow.get('ch-width'), {
			all: false,
			self: false,
			origins: [],
		});
		assert.equal(allow.get('ch-rtt').all, true);

		const delegate = mod.parseDelegateCH(
			'sec-ch-ua-arch https://cdn.example https://api.example; sec-ch-dpr https://img.example',
		);
		assert.deepEqual(delegate.get('sec-ch-ua-arch'), [
			'https://cdn.example',
			'https://api.example',
		]);
		assert.deepEqual(delegate.get('sec-ch-dpr'), ['https://img.example']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
