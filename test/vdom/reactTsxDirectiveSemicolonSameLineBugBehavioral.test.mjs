import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadTransform() {
	const entry = path.join(ROOT, 'src/realm/reactTsxRuntime.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { transformReactTsx } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).transformReactTsx;
}

test('transformReactTsx detects use client and use server directives followed by semicolon and same-line code', async () => {
	const transformReactTsx = await loadTransform();

	const clientSameLine = transformReactTsx("'use client'; const a = 1;");
	assert.equal(clientSameLine.isClientModule, true);
	assert.deepEqual(clientSameLine.directives, ['use client']);

	const serverSameLine = transformReactTsx(
		'"use server"; export const fn = 1;',
	);
	assert.equal(serverSameLine.isServerModule, true);
	assert.deepEqual(serverSameLine.directives, ['use server']);

	const multiSameLine = transformReactTsx(
		"'use strict'; 'use client'; const x = 2;",
	);
	assert.equal(multiSameLine.isClientModule, true);
	assert.deepEqual(multiSameLine.directives, ['use client']);

	// Without semicolon, non-newline trailing expression is NOT a directive.
	const notDirective = transformReactTsx("'use client' + '!';");
	assert.equal(notDirective.isClientModule, false);
	assert.deepEqual(notDirective.directives, []);

	// Existing newline-separated form stays intact.
	const clientNewline = transformReactTsx("'use client';\nconst a = 1;");
	assert.equal(clientNewline.isClientModule, true);
	assert.deepEqual(clientNewline.directives, ['use client']);
});
