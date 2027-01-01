import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('colorScheme schemeOf and frameColorScheme handle fast, token, and fallback paths', () => {
	const { frameColorScheme, schemeOf } = loadTs(
		'src/controller/colorScheme.ts',
	);

	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('auto'), undefined);
	assert.equal(schemeOf(null), undefined);

	assert.equal(frameColorScheme({}), 'light');

	const makeEl = ({
		contentWindow,
		colorScheme,
		parentDark = false,
		throwStyle = false,
		throwMedia = false,
	}) => ({
		ownerDocument: {
			defaultView: {
				getComputedStyle: () => {
					if (throwStyle) throw new Error('detached');
					return { colorScheme };
				},
				matchMedia: function (query) {
					if (throwMedia) throw new Error('no media');
					assert.equal(query, '(prefers-color-scheme: dark)');
					if (this && typeof this.__dark === 'boolean') {
						return { matches: this.__dark };
					}
					return { matches: parentDark };
				},
			},
		},
		get contentWindow() {
			if (contentWindow === 'throw') throw new Error('cross-origin');
			return contentWindow;
		},
	});

	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: { __dark: true }, colorScheme: 'light' }),
		),
		'dark',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: { __dark: false }, colorScheme: 'dark' }),
		),
		'light',
	);
	assert.equal(
		frameColorScheme(makeEl({ contentWindow: 'throw', colorScheme: 'dark' })),
		'dark',
	);
	assert.equal(
		frameColorScheme(makeEl({ contentWindow: 'throw', colorScheme: 'light' })),
		'light',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: null, colorScheme: 'only\u00a0DARK' }),
		),
		'dark',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: null, colorScheme: '  light\t ' }),
		),
		'light',
	);
	assert.equal(
		frameColorScheme(
			makeEl({
				contentWindow: null,
				colorScheme: 'light dark',
				parentDark: true,
			}),
		),
		'dark',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: null, colorScheme: 'normal', parentDark: true }),
		),
		'dark',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: null, throwStyle: true, parentDark: true }),
		),
		'dark',
	);
	assert.equal(
		frameColorScheme(
			makeEl({ contentWindow: null, colorScheme: 'normal', throwMedia: true }),
		),
		'light',
	);
});

test('searchEngines matches by id and normalized template stem', () => {
	const { SEARCH_ENGINES, searchEngine } = loadTs(
		'src/bootstrapper/searchEngines.ts',
	);

	assert.ok(SEARCH_ENGINES.length >= 5);
	const ids = new Set(SEARCH_ENGINES.map((e) => e.id));
	assert.equal(ids.size, SEARCH_ENGINES.length);

	assert.equal(searchEngine('google')?.id, 'google');
	assert.equal(searchEngine('brave')?.id, 'brave');
	assert.equal(
		searchEngine('https://www.google.com/search?q=%s')?.id,
		'google',
	);
	assert.equal(searchEngine('http://google.com/search?q=%s')?.id, 'google');
	assert.equal(
		searchEngine('https://search.brave.com/search?q=%s&source=web')?.id,
		'brave',
	);
	assert.equal(searchEngine('https://duckduckgo.com/?q=%s')?.id, 'duckduckgo');
	assert.equal(
		searchEngine('https://www.google.com/search?q=no-placeholder'),
		null,
	);
	assert.equal(searchEngine('unknown-engine'), null);
});
