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
		`stomp-xml-urlshape-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const xmlOut = join(outDir, 'xmlStylesheet.mjs');
	const urlOut = join(outDir, 'urlShape.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/xmlStylesheet.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: xmlOut,
		}),
		esbuild.build({
			entryPoints: ['src/urlShape.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: urlOut,
		}),
	]);
	const [xmlStylesheet, urlShape] = await Promise.all([
		import(pathToFileURL(xmlOut).href),
		import(pathToFileURL(urlOut).href),
	]);
	return {
		xmlStylesheet,
		urlShape,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('xmlStylesheet pseudoAttributes parses XML syntax, decodes entities, and rejects malformed input (E1133)', async () => {
	const { xmlStylesheet, cleanup } = await loadModules();
	try {
		const { pseudoAttributes } = xmlStylesheet;

		assert.equal(pseudoAttributes('').size, 0);
		assert.equal(pseudoAttributes('   \t\n  ').size, 0);

		const data = `type = "text/css" href='a.css?x=1&amp;y=2&lt;&gt;&quot;&apos;&#65;&#x42;&#X43;&#0;&#x110000;&unknown;'  `;
		const attrs = pseudoAttributes(data);
		assert.ok(attrs);
		assert.equal(attrs.get('type').value, 'text/css');
		assert.equal(
			data.slice(attrs.get('type').start, attrs.get('type').end),
			'text/css',
		);
		const href = attrs.get('href');
		assert.equal(href.value, 'a.css?x=1&y=2<>"\'ABC&#0;&#x110000;&unknown;');
		assert.equal(
			data.slice(href.start, href.end).startsWith('a.css?x=1'),
			true,
		);

		// Reject missing whitespace, duplicates, '<' in value, unquoted value, trailing junk
		assert.equal(pseudoAttributes('type="text/css"href="a.css"'), null);
		assert.equal(pseudoAttributes('href="a.css" href="b.css"'), null);
		assert.equal(pseudoAttributes('href="a<b.css"'), null);
		assert.equal(pseudoAttributes('href=a.css'), null);
		assert.equal(pseudoAttributes('href="a.css" trailing'), null);
	} finally {
		cleanup();
	}
});

test('xmlStylesheet stylesheetKind and mapStylesheetHref handle CSS, XSL, alternate, and escaping (E1133)', async () => {
	const { xmlStylesheet, cleanup } = await loadModules();
	try {
		const { stylesheetKind, mapStylesheetHref } = xmlStylesheet;

		assert.equal(stylesheetKind('href="a.css"'), 'css');
		assert.equal(stylesheetKind('type="text/css" href="a.css"'), 'css');

		for (const xslType of [
			'text/xml',
			'text/xsl',
			'application/xml',
			'application/xhtml+xml',
			'application/rss+xml',
			'application/atom+xml',
		]) {
			assert.equal(stylesheetKind(`type="${xslType}" href="t.xsl"`), 'xsl');
		}

		assert.equal(stylesheetKind('type="text/plain" href="a.txt"'), null);
		assert.equal(stylesheetKind('type="text/css"'), null);
		assert.equal(stylesheetKind('href="a.css" alternate="yes"'), null);
		assert.equal(stylesheetKind('href="a.css" alternate="yes" title=""'), null);
		assert.equal(
			stylesheetKind('href="a.css" alternate="yes" title="Alt"'),
			'css',
		);
		assert.equal(stylesheetKind('href="a.css"href="b.css"'), null);

		const seen = [];
		const rewritten = mapStylesheetHref(
			'type="text/css" href="a.css?x=1&amp;y=2" title="Main"',
			(href) => {
				seen.push(href);
				return `/proxy/${href}<"'`;
			},
		);
		assert.deepEqual(seen, ['a.css?x=1&y=2']);
		assert.equal(
			rewritten,
			'type="text/css" href="/proxy/a.css?x=1&amp;y=2&lt;&quot;&apos;" title="Main"',
		);
		assert.equal(
			mapStylesheetHref('href="a.css"', () => null),
			null,
		);
		assert.equal(
			mapStylesheetHref('type="text/css"', () => '/x.css'),
			null,
		);
		assert.equal(
			mapStylesheetHref('bad', () => '/x.css'),
			null,
		);
	} finally {
		cleanup();
	}
});

test('urlShape preserves empty query/fragment, data bodies, withQuery, and unresolvable checks (E1133)', async () => {
	const { urlShape, cleanup } = await loadModules();
	try {
		const {
			beforeFragment,
			fragmentOf,
			queryOf,
			dataBody,
			withQuery,
			unresolvable,
		} = urlShape;

		assert.equal(beforeFragment('https://ex.test/p?#'), 'https://ex.test/p?');
		assert.equal(
			beforeFragment(new URL('https://ex.test/p?a=1#frag')),
			'https://ex.test/p?a=1',
		);
		assert.equal(beforeFragment('https://ex.test/p'), 'https://ex.test/p');

		assert.equal(fragmentOf('https://ex.test/p#'), '#');
		assert.equal(fragmentOf(new URL('https://ex.test/p#frag')), '#frag');
		assert.equal(fragmentOf('https://ex.test/p?a=1'), '');

		assert.equal(queryOf('https://ex.test/p?'), '?');
		assert.equal(queryOf('https://ex.test/p?#frag'), '?');
		assert.equal(queryOf(new URL('https://ex.test/p?a=1#frag')), '?a=1');
		assert.equal(queryOf('https://ex.test/p#frag?notquery'), '');
		assert.equal(queryOf('https://ex.test/p'), '');

		assert.equal(
			dataBody(new URL('data:text/plain,hello?world#frag')),
			'text/plain,hello?world',
		);
		assert.equal(
			dataBody(new URL('data:text/plain,hello?world')),
			'text/plain,hello?world',
		);

		assert.equal(
			withQuery(new URL('https://ex.test/p?old=1#frag'), '?').href,
			'https://ex.test/p?#frag',
		);
		assert.equal(
			withQuery(new URL('https://ex.test/p?old=1#'), '').href,
			'https://ex.test/p#',
		);
		assert.equal(
			withQuery(new URL('https://ex.test/p#?keep'), '?a=2').href,
			'https://ex.test/p?a=2#?keep',
		);

		assert.equal(unresolvable('relative/path', 'https://ex.test/a/b'), false);
		assert.equal(unresolvable('https://ex.test/ok', 'https://ex.test/'), false);
		assert.equal(unresolvable('not a single url', 'https://ex.test/'), false);
		assert.equal(unresolvable('https://', 'https://ex.test/'), true);
		assert.equal(unresolvable('//:0', 'https://ex.test/'), true);
		assert.equal(
			unresolvable('http://[::1]:999999/', 'https://ex.test/'),
			true,
		);
	} finally {
		cleanup();
	}
});
