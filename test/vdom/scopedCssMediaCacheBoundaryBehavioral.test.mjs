import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadScopedCSS() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					evaluateMediaQuery,
					ScopedStyleEngine,
					scopeCSS,
					clearScopedCSSCache,
					getScopedCSSCacheStats,
				} from './src/vdom/ScopedCSS.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

function makeFakeElement(tag, attrs = {}) {
	const map = new Map(Object.entries(attrs));
	const classes = new Set(
		(map.get('class') ?? '').split(/\s+/).filter(Boolean),
	);
	return {
		nodeType: 1,
		tagName: tag.toUpperCase(),
		localName: tag.toLowerCase(),
		id: map.get('id') ?? '',
		parentElement: null,
		parentNode: null,
		ownerDocument: null,
		childNodes: [],
		children: [],
		hasClass: (name) => classes.has(name),
		getAttribute: (name) => (map.has(name) ? map.get(name) : null),
		hasAttribute: (name) => map.has(name),
		getAttributeNames: () => [...map.keys()],
		get attributes() {
			return [...map.entries()].map(([name, value]) => ({ name, value }));
		},
	};
}

test('evaluateMediaQuery handles media types, not/only modifiers, dynamic viewport, and color scheme', async () => {
	const { evaluateMediaQuery } = await loadScopedCSS();

	const desktop = {
		width: 1280,
		height: 800,
		mediaType: 'screen',
		colorScheme: 'light',
	};
	const mobileDark = {
		width: 390,
		height: 844,
		mediaType: 'screen',
		colorScheme: 'dark',
	};
	const printEnv = { width: 816, height: 1056, mediaType: 'print' };

	assert.equal(evaluateMediaQuery('all', desktop), true);
	assert.equal(evaluateMediaQuery('screen', desktop), true);
	assert.equal(evaluateMediaQuery('print', desktop), false);
	assert.equal(evaluateMediaQuery('print', printEnv), true);
	assert.equal(evaluateMediaQuery('only screen', desktop), true);
	assert.equal(evaluateMediaQuery('not print', desktop), true);
	assert.equal(evaluateMediaQuery('not print', printEnv), false);
	assert.equal(evaluateMediaQuery('speech, tty, tv, braille', desktop), false);
	assert.equal(
		evaluateMediaQuery('not print and (min-width: 1000px)', desktop),
		true,
	);
	assert.equal(
		evaluateMediaQuery('not screen and (min-width: 1000px)', desktop),
		false,
	);
	assert.equal(
		evaluateMediaQuery('not screen and (min-width: 1000px)', mobileDark),
		true,
	);

	// Dynamic viewport and prefers-color-scheme changes
	assert.equal(evaluateMediaQuery('(min-width: 768px)', desktop), true);
	assert.equal(evaluateMediaQuery('(min-width: 768px)', mobileDark), false);
	assert.equal(evaluateMediaQuery('(max-width: 600px)', mobileDark), true);
	assert.equal(
		evaluateMediaQuery('(prefers-color-scheme: dark)', desktop),
		false,
	);
	assert.equal(
		evaluateMediaQuery('(prefers-color-scheme: dark)', mobileDark),
		true,
	);
	assert.equal(
		evaluateMediaQuery(
			'print, (min-width: 768px) and (prefers-color-scheme: light)',
			desktop,
		),
		true,
	);
});

test('evaluateMediaQuery handles empty, comment-only, nullish, and malformed queries', async () => {
	const { evaluateMediaQuery } = await loadScopedCSS();
	const env = { width: 1024, height: 768, mediaType: 'screen' };

	assert.equal(evaluateMediaQuery('', env), true);
	assert.equal(evaluateMediaQuery('   ', env), true);
	assert.equal(evaluateMediaQuery('/* only comment */', env), true);
	assert.equal(evaluateMediaQuery(null, env), true);
	assert.equal(evaluateMediaQuery(undefined, env), true);
	assert.equal(evaluateMediaQuery(' , , ', env), false);
	assert.equal(evaluateMediaQuery('()', env), false);
	assert.equal(evaluateMediaQuery('(', env), false);
	assert.equal(evaluateMediaQuery('(unknown-feature: 123px)', env), false);
	assert.equal(evaluateMediaQuery('not (', env), false);
	assert.equal(evaluateMediaQuery('screen /* unclosed comment', env), true);
	assert.equal(evaluateMediaQuery('garbage tokens here', env), false);
});

test('ScopedStyleEngine invalidates mediaEvalCache on setMediaEnv and bounds cache at 2048 entries', async () => {
	const { ScopedStyleEngine } = await loadScopedCSS();
	const engine = new ScopedStyleEngine('inst-media', {
		width: 400,
		height: 800,
		colorScheme: 'light',
	});

	const el = makeFakeElement('div', { class: 'box' });
	engine.addStylesheet(
		`
			.box { color: black; }
			@media (min-width: 800px) { .box { color: blue; } }
			@media (prefers-color-scheme: dark) { .box { background-color: navy; } }
		`,
	);

	assert.equal(engine.getComputedStyle(el).getPropertyValue('color'), 'black');
	assert.equal(
		engine.getComputedStyle(el).getPropertyValue('background-color'),
		'',
	);

	// Updating width clears mediaEvalCache and flips min-width rule on.
	engine.setMediaEnv({ width: 1200 });
	assert.equal(engine.getComputedStyle(el).getPropertyValue('color'), 'blue');
	assert.equal(
		engine.getComputedStyle(el).getPropertyValue('background-color'),
		'',
	);

	// Updating colorScheme clears mediaEvalCache and flips dark rule on.
	engine.setMediaEnv({ colorScheme: 'dark' });
	assert.equal(engine.getComputedStyle(el).getPropertyValue('color'), 'blue');
	assert.equal(
		engine.getComputedStyle(el).getPropertyValue('background-color'),
		'navy',
	);

	// Populate > 2048 distinct @media rules to exercise the 2048-entry cap.
	const rules = [];
	for (let i = 1; i <= 2060; i++) {
		rules.push(`@media (min-width: ${i}px) { .cap-${i} { z-index: ${i}; } }`);
	}
	engine.addStylesheet(rules.join('\n'));
	const capEl = makeFakeElement('div', { class: 'cap-2060' });
	assert.equal(
		engine.getComputedStyle(capEl).getPropertyValue('z-index'),
		'auto',
	);
	engine.setMediaEnv({ width: 2100 });
	assert.equal(
		engine.getComputedStyle(capEl).getPropertyValue('z-index'),
		'2060',
	);
});

test('scopeCSS cache tracks hits, misses, evictions past maxEntries, and clears cleanly', async () => {
	const { scopeCSS, clearScopedCSSCache, getScopedCSSCacheStats } =
		await loadScopedCSS();

	clearScopedCSSCache();
	const initial = getScopedCSSCacheStats();
	assert.equal(initial.entries, 0);
	assert.equal(initial.hits, 0);
	assert.equal(initial.misses, 0);

	const css = '.alpha { color: red; }';
	scopeCSS(css, { instanceId: 'c1' });
	scopeCSS(css, { instanceId: 'c1' });
	const afterHit = getScopedCSSCacheStats();
	assert.equal(afterHit.misses, 1);
	assert.equal(afterHit.hits, 1);
	assert.equal(afterHit.entries, 1);

	const limit = afterHit.maxEntries;
	for (let i = 0; i < limit + 5; i++) {
		scopeCSS(`.k-${i} { margin: ${i}px; }`, { instanceId: 'c1' });
	}
	const afterEvict = getScopedCSSCacheStats();
	assert.ok(afterEvict.entries <= limit);
	assert.ok(afterEvict.evictions >= 5);

	clearScopedCSSCache();
	assert.equal(getScopedCSSCacheStats().entries, 0);
});
