import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRegistry() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-registry-helpers-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'registry.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/registry.ts'],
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

test('server extensions registry: sitePattern, registrationEntry, and userScriptEntry', async () => {
	const { mod, cleanup } = await loadRegistry();
	try {
		assert.equal(
			mod.sitePattern(' https://example.org/* '),
			'https://example.org/*',
		);
		assert.equal(
			mod.sitePattern('http://*.example.org:8080/a/*'),
			'http://*.example.org:8080/a/*',
		);
		assert.equal(mod.sitePattern('*://*/*'), '*://*/*');
		assert.throws(
			() => mod.sitePattern('ftp://example.org/*'),
			/Invalid host\./,
		);
		assert.throws(() => mod.sitePattern('example.org'), /Invalid host\./);
		assert.throws(
			() => mod.sitePattern('https://example.org'),
			/Invalid host\./,
		);

		assert.throws(
			() => mod.registrationEntry({ id: '' }),
			/Invalid content script id/,
		);
		assert.throws(
			() => mod.registrationEntry({ id: '_internal' }),
			/Invalid content script id/,
		);

		const reg = mod.registrationEntry({
			id: 'ab',
			matches: ['https://example.org/*'],
			excludeMatches: ['https://example.org/admin/*'],
			js: ['/dir/cs.js'],
			css: ['/dir/cs.css'],
			runAt: 'document_start',
			allFrames: true,
			matchOriginAsFallback: true,
			world: 'MAIN',
			persistAcrossSessions: false,
		});
		assert.equal(reg.key, 'r6162');
		assert.equal(reg.id, 'ab');
		assert.deepEqual(reg.js, ['dir/cs.js']);
		assert.deepEqual(reg.css, ['dir/cs.css']);
		assert.equal(reg.runAt, 'document_start');
		assert.equal(reg.allFrames, true);
		assert.equal(reg.local, 'origin');
		assert.equal(reg.world, 'MAIN');
		assert.equal(reg.persistAcrossSessions, false);

		const regDefault = mod.registrationEntry({ id: 'x' });
		assert.equal(regDefault.runAt, 'document_idle');
		assert.equal(regDefault.allFrames, false);
		assert.equal(regDefault.world, 'ISOLATED');
		assert.equal(regDefault.persistAcrossSessions, true);
		assert.equal('local' in regDefault, false);

		assert.throws(
			() => mod.userScriptEntry({ id: '' }),
			/Invalid user script id/,
		);
		assert.throws(
			() => mod.userScriptEntry({ id: '_bad' }),
			/Invalid user script id/,
		);

		const us = mod.userScriptEntry({
			id: 'u1',
			matches: ['https://site.test/*'],
			includeGlobs: ['*foo*'],
			excludeGlobs: ['*bar*'],
			js: [{ code: 'console.log(1)' }, { file: '/scripts/a.js' }],
			runAt: 'document_end',
			allFrames: true,
		});
		assert.equal(us.key, 'u7531');
		assert.equal(us.world, 'USER_SCRIPT');
		assert.equal(us.runAt, 'document_end');
		assert.equal(us.allFrames, true);
		assert.deepEqual(us.js, ['\0code:console.log(1)', 'scripts/a.js']);
		assert.deepEqual(us.css, []);
		assert.deepEqual(us.includeGlobs, ['*foo*']);
		assert.deepEqual(us.excludeGlobs, ['*bar*']);

		const usMain = mod.userScriptEntry({ id: 'm', world: 'MAIN' });
		assert.equal(usMain.world, 'MAIN');
		assert.equal(usMain.runAt, 'document_idle');
	} finally {
		cleanup();
	}
});
