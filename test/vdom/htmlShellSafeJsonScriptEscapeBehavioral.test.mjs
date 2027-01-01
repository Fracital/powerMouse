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
	const outFile = join(outDir, 'htmlShell.mjs');
	await esbuild.build({
		entryPoints: ['src/htmlShell.ts'],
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
