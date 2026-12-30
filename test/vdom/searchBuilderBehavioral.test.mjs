import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}search-builder-entry.mjs`;
const bundle = `${outDir}search-builder.mjs`;

writeFileSync(
	entry,
	`export { default as SearchBuilder } from ${JSON.stringify(`${root}src/bootstrapper/SearchBuilder.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { SearchBuilder } = await import(pathToFileURL(bundle).href);
const sb = new SearchBuilder('https://search.test/?q=%s');

test('SearchBuilder preserves allowed schemes and searches disallowed or unknown schemes', () => {
	assert.equal(sb.query('HTTPS://EXAMPLE.COM'), 'https://example.com/');
	assert.equal(sb.query('http://example.com/p'), 'http://example.com/p');
	assert.equal(
		sb.query('ftp://files.example.com/a'),
		'ftp://files.example.com/a',
	);
	assert.equal(sb.query('about:blank'), 'about:blank');
	assert.equal(sb.query('data:text/plain,hi'), 'data:text/plain,hi');
	assert.equal(sb.query('mailto:a@b.test'), 'mailto:a@b.test');

	assert.equal(
		sb.query('javascript:alert(1)'),
		'https://search.test/?q=javascript%3Aalert(1)',
	);
	assert.equal(
		sb.query('chrome://settings'),
		'https://search.test/?q=chrome%3A%2F%2Fsettings',
	);
	assert.equal(
		sb.query('unknown:value'),
		'https://search.test/?q=unknown%3Avalue',
	);
	assert.equal(
		sb.query('https://[::bad'),
		'https://search.test/?q=https%3A%2F%2F%5B%3A%3Abad',
	);
});

test('SearchBuilder upgrades public hosts to https and keeps private/IP/port hosts on http', () => {
	assert.equal(sb.query('example.com/a b'), 'https://example.com/a%20b');
	assert.equal(sb.query('localhost'), 'http://localhost/');
	assert.equal(sb.query('localhost:8080/x'), 'http://localhost:8080/x');
	assert.equal(sb.query('192.168.0.1'), 'http://192.168.0.1/');
	assert.equal(sb.query('[::1]:3000/ok'), 'http://[::1]:3000/ok');
	assert.equal(sb.query('printer.local'), 'http://printer.local/');
	assert.equal(sb.query('app.test'), 'http://app.test/');
	assert.equal(sb.query('example.com:8443'), 'http://example.com:8443/');
	assert.equal(sb.query('intranet:8080'), 'http://intranet:8080/');
});

test('SearchBuilder falls back to search template for non-host queries', () => {
	assert.equal(sb.query('hello world'), 'https://search.test/?q=hello%20world');
	assert.equal(sb.query('1.5'), 'https://search.test/?q=1.5');
	assert.equal(sb.query('   '), 'https://search.test/?q=');
	assert.equal(
		sb.query('user@example.com'),
		'https://search.test/?q=user%40example.com',
	);
});
