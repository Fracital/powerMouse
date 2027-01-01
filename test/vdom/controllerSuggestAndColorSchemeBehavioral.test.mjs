import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-suggest-scheme-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { parseSuggestions, suggestUrl, untilAborted } from ${JSON.stringify(join(process.cwd(), 'src/controller/suggest.ts'))};`,
			`export { schemeOf } from ${JSON.stringify(join(process.cwd(), 'src/controller/colorScheme.ts'))};`,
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

test('parseSuggestions handles OpenSearch, DuckDuckGo phrases, dedupe, echo removal, limits, and invalid payloads (E1003)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { parseSuggestions, suggestUrl, untilAborted } = mod;

		assert.deepEqual(
			parseSuggestions(
				['cat', ['  cat  ', 'Cat food', 'cat   food', 'cat toys', '']],
				'cat',
			),
			['Cat food', 'cat toys'],
		);

		assert.deepEqual(
			parseSuggestions(
				[{ phrase: 'Rust' }, { phrase: 'rust lang' }, { phrase: 'RUST LANG' }],
				'rust',
				2,
			),
			['rust lang'],
		);

		assert.deepEqual(parseSuggestions(null, 'cat'), []);
		assert.deepEqual(parseSuggestions('bad', 'cat'), []);
		assert.deepEqual(parseSuggestions([1, 2, 3], 'cat'), []);
		assert.deepEqual(parseSuggestions(['cat', ['a']], 'cat', 0), []);

		// suggestUrl validates endpoint template and encodes query
		const url = suggestUrl('a b', {
			endpoint: 'https://example.com/s?q=%s',
		});
		assert.equal(url.href, 'https://example.com/s?q=a%20b');
		assert.throws(
			() => suggestUrl('a', { endpoint: 'ftp://example.com/s?q=%s' }),
			TypeError,
		);
		assert.throws(
			() => suggestUrl('a', { endpoint: 'https://example.com/no-token' }),
			TypeError,
		);

		// untilAborted rejects immediately when signal is already aborted
		const ctrl = new AbortController();
		const reason = new Error('cancelled');
		ctrl.abort(reason);
		await assert.rejects(
			() => untilAborted(new Promise(() => {}), ctrl.signal),
			(err) => err === reason,
		);
	} finally {
		cleanup();
	}
});

test('schemeOf accepts only light and dark strings (E1003)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { schemeOf } = mod;
		assert.equal(schemeOf('light'), 'light');
		assert.equal(schemeOf('dark'), 'dark');
		assert.equal(schemeOf('LIGHT'), undefined);
		assert.equal(schemeOf('auto'), undefined);
		assert.equal(schemeOf(null), undefined);
		assert.equal(schemeOf(undefined), undefined);
	} finally {
		cleanup();
	}
});
