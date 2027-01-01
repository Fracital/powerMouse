import assert from 'node:assert/strict';
import fs, { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function extractFn(filePath, fnName) {
	const src = fs.readFileSync(filePath, 'utf8');
	const start = src.indexOf(`function ${fnName}(`);
	assert.ok(start >= 0, `missing ${fnName} in ${filePath}`);
	let parenDepth = 0;
	let inParams = false;
	let paramsDone = false;
	let open = false;
	let depth = 0;
	let end = -1;
	for (let i = start; i < src.length; i++) {
		const ch = src[i];
		if (!paramsDone) {
			if (ch === '(') {
				parenDepth++;
				inParams = true;
			} else if (ch === ')') {
				parenDepth--;
				if (inParams && parenDepth === 0) paramsDone = true;
			}
			continue;
		}
		if (!open) {
			if (ch === '{' && (src[i + 1] === '\n' || src[i + 1] === '\r')) {
				depth = 1;
				open = true;
			}
			continue;
		}
		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	assert.ok(end > start, `unterminated ${fnName} in ${filePath}`);
	const outDir = join(tmpdir(), `stomp-e1284-${fnName}-${process.pid}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${fnName}.mjs`);
	const transformed = await esbuild.transform(
		`export ${src.slice(start, end)}`,
		{
			loader: 'ts',
			format: 'esm',
		},
	);
	fs.writeFileSync(outFile, transformed.code);
	return {
		fn: (await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`))[
			fnName
		],
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('rewrites.fastPathnameOf and called.fastPathname reject % and encoded characters (E1284)', async () => {
	const r1 = await extractFn('src/server/rewrites.ts', 'fastPathnameOf');
	const r2 = await extractFn('src/server/called.ts', 'fastPathname');
	try {
		const badPaths = [
			'https://example.com/a/%2e/b',
			'https://example.com/a/%2E/b',
			'https://example.com/a/%2e%2e/b',
			'https://example.com/a/%2e#f',
			'https://example.com/a/"b',
			'https://example.com/a<b>c',
			'https://example.com/a`b',
			'https://example.com/a{b}c',
		];
		for (const [name, fn] of [
			['fastPathnameOf', r1.fn],
			['fastPathname', r2.fn],
		]) {
			for (const url of badPaths) {
				assert.equal(fn(url), null, `${name} should reject ${url}`);
			}
			assert.equal(fn('https://example.com/ok/path?x=1#h'), '/ok/path');
			assert.equal(fn('https://example.com'), '/');
		}
	} finally {
		r1.cleanup();
		r2.cleanup();
	}
});

test('controller fastLowerHost defers xn-- punycode labels to URL ToASCII validation (E1284)', async () => {
	const outDir = join(
		tmpdir(),
		`stomp-e1284-ctrl-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'controller.mjs');
	try {
		await esbuild.build({
			entryPoints: ['src/controller/index.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: outFile,
		});
		const { fastLowerHost } = await import(pathToFileURL(outFile).href);
		assert.equal(fastLowerHost('https://xn--99999999/a'), null);
		assert.equal(fastLowerHost('https://xn--/a'), null);
		assert.equal(
			fastLowerHost('https://example.com/xn--in-path'),
			'example.com',
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
