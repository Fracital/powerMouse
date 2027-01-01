import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadHtmlShell() {
	const outDir = join(
		tmpdir(),
		`stomp-html-shell-safejson-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'htmlShell.mjs');
	const { writeFileSync } = await import('node:fs');
	writeFileSync(
		entry,
		[
			`export { scriptFacts, modifyHTML } from ${JSON.stringify(join(process.cwd(), 'src/htmlShell.ts'))};`,
			`export { default as StompURL } from ${JSON.stringify(join(process.cwd(), 'src/StompURL.ts'))};`,
			`export { Base64Codec } from ${JSON.stringify(join(process.cwd(), 'src/Codecs.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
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

test('htmlShell scriptFacts escapes </script> and line separators via safeJson (E952)', async () => {
	const { mod, cleanup } = await loadHtmlShell();
	try {
		const { scriptFacts } = mod;
		assert.equal(scriptFacts(undefined), '');

		const out = scriptFacts({
			evaluates: true,
			nonce: 'abc</script><script>alert(1)</script>',
			reportTo: {
				default: 'https://example.com/report?</script>',
			},
		});
		assert.equal(out.includes('</script>'), false);
		assert.equal(out.includes('<script>'), false);
		assert.ok(out.includes('\\u003c/script>'));
		assert.ok(out.includes('\\u003cscript>'));
	} finally {
		cleanup();
	}
});

test('htmlShell modifyHTML escapes config and codec key inside createClient via safeJson (E953)', async () => {
	const { mod, cleanup } = await loadHtmlShell();
	try {
		const { modifyHTML, StompURL, Base64Codec } = mod;
		const codec = new Base64Codec();
		codec.key = 'k</script><script>x</script>';
		const config = {
			directory: '/stomp/tab1/',
			scope: '/stomp/',
			codec,
			userAgent: 'UA</script><script>alert(2)</script>',
		};
		const url = new StompURL('https://example.com/', codec, config.directory);
		const out = modifyHTML(
			'<!doctype html><html><head></head><body>ok</body></html>',
			url,
			config,
			{},
		);
		const start = out.indexOf('createClient(');
		assert.ok(start !== -1);
		const call = out.slice(start, start + 300);
		assert.equal(call.includes('</script>'), false);
		assert.ok(call.includes('\\u003c/script>'));

		// P656: undefined codec.key / config fields must not throw inside safeJson.
		const defaultCodec = new Base64Codec();
		defaultCodec.key = undefined;
		const undefOut = modifyHTML(
			'<!doctype html><html><head></head><body>ok</body></html>',
			new StompURL('https://example.com/', defaultCodec, '/stomp/tab2/'),
			{ directory: '/stomp/tab2/', scope: '/stomp/', codec: defaultCodec },
			{},
		);
		assert.ok(undefOut.includes('createClient('));
		assert.ok(undefOut.includes('undefined'));
	} finally {
		cleanup();
	}
});
