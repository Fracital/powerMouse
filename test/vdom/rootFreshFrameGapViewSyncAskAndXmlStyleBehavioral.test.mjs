import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-root-fgss-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFresh = join(outDir, 'freshFrame.mjs');
	const outGap = join(outDir, 'gapView.mjs');
	const outSync = join(outDir, 'syncAsk.mjs');
	const outXsl = join(outDir, 'xmlStylesheet.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/freshFrame.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outFresh,
		}),
		esbuild.build({
			entryPoints: ['src/gapView.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outGap,
		}),
		esbuild.build({
			entryPoints: ['src/syncAsk.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outSync,
		}),
		esbuild.build({
			entryPoints: ['src/xmlStylesheet.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outXsl,
		}),
	]);
	const [fresh, gap, sync, xsl] = await Promise.all([
		import(pathToFileURL(outFresh).href),
		import(pathToFileURL(outGap).href),
		import(pathToFileURL(outSync).href),
		import(pathToFileURL(outXsl).href),
	]);
	return {
		fresh,
		gap,
		sync,
		xsl,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root freshFrame, gapView, syncAsk, and xmlStylesheet behavioral', async () => {
	const { fresh, gap, sync, xsl, cleanup } = await loadModules();
	try {
		// freshFrame
		assert.equal(fresh.FRESH_FRAME_EVENT, '$stomp$freshframe');
		const docHtml = fresh.freshFrameDocument(
			'https://next.test/a</script><img onerror=1>',
		);
		assert.ok(docHtml.startsWith('<!doctype html><script>'));
		assert.ok(!docHtml.includes('</script><img'));
		assert.ok(docHtml.includes('\\u003c/script>'));

		// gapView deletes only the 5 own properties
		const fakeDoc = {};
		for (const key of [
			'URL',
			'documentURI',
			'baseURI',
			'referrer',
			'domain',
			'title',
		]) {
			Object.defineProperty(fakeDoc, key, {
				get: () => key,
				configurable: true,
			});
		}
		gap.closeGapView(fakeDoc);
		assert.equal(Object.hasOwn(fakeDoc, 'URL'), false);
		assert.equal(Object.hasOwn(fakeDoc, 'documentURI'), false);
		assert.equal(Object.hasOwn(fakeDoc, 'baseURI'), false);
		assert.equal(Object.hasOwn(fakeDoc, 'referrer'), false);
		assert.equal(Object.hasOwn(fakeDoc, 'domain'), false);
		assert.equal(Object.hasOwn(fakeDoc, 'title'), true);

		// syncAsk constants
		assert.equal(sync.SYNC_ANSWER_HEADER, 'x-stomp-sync-answer');
		assert.equal(sync.SYNC_PROBE_HEADER, 'x-stomp-sync-probe');
		assert.equal(sync.SYNC_ASK_MS, 250);

		// xmlStylesheet: pseudoAttributes, stylesheetKind, mapStylesheetHref
		const attrs = xsl.pseudoAttributes(
			'type="text/xsl" href=\'a.xsl?x=1&amp;y=&#x32;\'',
		);
		assert.equal(attrs?.get('type')?.value, 'text/xsl');
		assert.equal(attrs?.get('href')?.value, 'a.xsl?x=1&y=2');
		// Duplicate attribute or missing whitespace returns null
		assert.equal(xsl.pseudoAttributes('href="a" href="b"'), null);
		assert.equal(xsl.pseudoAttributes('href="a"type="text/css"'), null);

		assert.equal(xsl.stylesheetKind('href="s.css"'), 'css');
		assert.equal(xsl.stylesheetKind('href="s.css" type="text/css"'), 'css');
		assert.equal(xsl.stylesheetKind('href="s.xsl" type="text/xsl"'), 'xsl');
		assert.equal(xsl.stylesheetKind('href="s.css" alternate="yes"'), null);
		assert.equal(
			xsl.stylesheetKind('href="s.css" alternate="yes" title="Dark"'),
			'css',
		);
		assert.equal(xsl.stylesheetKind('type="text/css"'), null);
		assert.equal(
			xsl.stylesheetKind('href="s.bin" type="application/octet-stream"'),
			null,
		);

		assert.equal(
			xsl.mapStylesheetHref(
				'type="text/css" href="old.css"',
				(h) => `${h}?a=1&b="2"`,
			),
			'type="text/css" href="old.css?a=1&amp;b=&quot;2&quot;"',
		);
		assert.equal(
			xsl.mapStylesheetHref('href="old.css"', () => null),
			null,
		);
		assert.equal(
			xsl.mapStylesheetHref('type="text/css"', () => 'new.css'),
			null,
		);
	} finally {
		cleanup();
	}
});
