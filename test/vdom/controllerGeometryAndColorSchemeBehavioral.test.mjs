import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('shareGeometry and sharedGeometry sanitize non-finite numbers and deep-freeze', async () => {
	const { shareGeometry, sharedGeometry } = await loadModule(
		'src/controller/geometry.ts',
	);
	const target = {};
	shareGeometry(target, {
		chrome: [16, Number.NaN],
		frames: [[10, 20, Number.POSITIVE_INFINITY, 100], null],
	});
	const read = sharedGeometry(target);
	assert.deepEqual(read.chrome, [16, 0]);
	assert.deepEqual(read.frames, [[10, 20, 0, 100], null]);
	assert.equal(Object.isFrozen(read), true);
	assert.equal(Object.isFrozen(read.chrome), true);
	assert.equal(Object.isFrozen(read.frames), true);
	assert.equal(Object.isFrozen(read.frames[0]), true);

	// Target without geometry returns undefined.
	assert.equal(sharedGeometry({}), undefined);
});

test('colorScheme resolves schemeOf and frameColorScheme across CSS keywords and fallbacks', async () => {
	const { schemeOf, frameColorScheme } = await loadModule(
		'src/controller/colorScheme.ts',
	);

	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('auto'), undefined);
	assert.equal(schemeOf(null), undefined);

	const makeElement = (colorScheme, parentDark = false) => ({
		contentWindow: null,
		ownerDocument: {
			defaultView: {
				getComputedStyle: () => ({ colorScheme }),
				matchMedia: () => ({ matches: parentDark }),
			},
		},
	});

	assert.equal(frameColorScheme(makeElement('dark', false)), 'dark');
	assert.equal(frameColorScheme(makeElement('light', true)), 'light');
	assert.equal(frameColorScheme(makeElement('only dark', false)), 'dark');
	assert.equal(frameColorScheme(makeElement('only\tLIGHT', true)), 'light');
	// Both light and dark or normal falls back to parent document matchMedia.
	assert.equal(frameColorScheme(makeElement('light dark', true)), 'dark');
	assert.equal(frameColorScheme(makeElement('light dark', false)), 'light');
	assert.equal(frameColorScheme(makeElement('normal', true)), 'dark');

	// Accessible same-origin contentWindow uses its own matchMedia.
	const sameOriginFrame = {
		contentWindow: { isInner: true },
		ownerDocument: {
			defaultView: {
				getComputedStyle: () => ({ colorScheme: 'light' }),
				matchMedia() {
					return { matches: Boolean(this?.isInner) };
				},
			},
		},
	};
	assert.equal(frameColorScheme(sameOriginFrame), 'dark');
});
