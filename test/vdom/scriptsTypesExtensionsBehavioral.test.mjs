import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('scripts/types-extensions.mjs appends .js and /index.js, copies src .d.ts, and fails on missing declarations', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'stomp-types-ext-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	mkdirSync(join(root, 'scripts'), { recursive: true });
	mkdirSync(join(root, 'dist/types/http3'), { recursive: true });
	mkdirSync(join(root, 'src'), { recursive: true });
	copyFileSync(
		'scripts/types-extensions.mjs',
		join(root, 'scripts/types-extensions.mjs'),
	);

	writeFileSync(join(root, 'dist/types/config.d.ts'), 'export const c: 1;\n');
	writeFileSync(
		join(root, 'dist/types/http3/index.d.ts'),
		'export const h: 2;\n',
	);
	writeFileSync(join(root, 'src/extra.d.ts'), 'export const e: 3;\n');
	writeFileSync(
		join(root, 'dist/types/entry.d.ts'),
		[
			"import { c } from './config';",
			"export * from './http3';",
			"export type E = typeof import('./extra').e;",
			"export type A = typeof import('./already.js');",
			'',
		].join('\n'),
	);

	const ok = spawnSync(
		process.execPath,
		[join(root, 'scripts/types-extensions.mjs')],
		{ encoding: 'utf8' },
	);
	assert.equal(ok.status, 0);
	assert.match(ok.stdout, /3 relative imports given their extension/);

	const rewritten = readFileSync(join(root, 'dist/types/entry.d.ts'), 'utf8');
	assert.ok(rewritten.includes("from './config.js'"));
	assert.ok(rewritten.includes("from './http3/index.js'"));
	assert.ok(rewritten.includes("import('./extra.js')"));
	assert.ok(rewritten.includes("import('./already.js')"));
	assert.equal(existsSync(join(root, 'dist/types/extra.d.ts')), true);

	// Missing declaration fails with exit code 1.
	writeFileSync(
		join(root, 'dist/types/broken.d.ts'),
		"import { m } from './missing';\n",
	);
	const fail = spawnSync(
		process.execPath,
		[join(root, 'scripts/types-extensions.mjs')],
		{ encoding: 'utf8' },
	);
	assert.equal(fail.status, 1);
	assert.match(fail.stderr, /no declaration for '\.\/missing'/);
});
