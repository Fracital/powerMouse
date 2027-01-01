import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseDeclarations } from './src/vdom/ScopedCSS.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('parseDeclarations strips CSS comments without corrupting neighboring properties', async () => {
	const { parseDeclarations } = await loadScopedCss();

	const decls = parseDeclarations(
		'color: red !important; /* fake: 1; */ background: blue;',
	);
	assert.deepEqual(decls, [
		{ property: 'color', value: 'red', important: true },
		{ property: 'background', value: 'blue', important: false },
	]);

	const inlineComment = parseDeclarations(
		'margin: /* left */ 10px 20px; padding: 4px; /* trailing',
	);
	assert.deepEqual(inlineComment, [
		{ property: 'margin', value: '10px 20px', important: false },
		{ property: 'padding', value: '4px', important: false },
	]);

	const quoted = parseDeclarations(
		'content: "/* not a comment */"; color: green;',
	);
	assert.deepEqual(quoted, [
		{ property: 'content', value: '"/* not a comment */"', important: false },
		{ property: 'color', value: 'green', important: false },
	]);

	const clean = parseDeclarations('display: flex; gap: 8px;');
	assert.deepEqual(clean, [
		{ property: 'display', value: 'flex', important: false },
		{ property: 'gap', value: '8px', important: false },
	]);
});
