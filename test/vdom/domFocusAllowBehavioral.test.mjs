import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeFrame(overrides = {}) {
	return {
		sandbox: null,
		target: 'https://a.test',
		self: 'https://a.test',
		pool: false,
		hidden: (granted) => `hidden:${granted}`,
		...overrides,
	};
}

test('focusAllow handles null allow, missing directive, and sandbox gating', async () => {
	const { focusAllow, FOCUS_FEATURE } = await bundleAndImport(
		'src/inject/dom/focusAllow.ts',
	);
	assert.equal(FOCUS_FEATURE, 'focus-without-user-activation');

	assert.equal(focusAllow(null, makeFrame({ sandbox: null })), 'hidden:true');
	assert.equal(
		focusAllow(null, makeFrame({ sandbox: 'allow-scripts' })),
		'hidden:false',
	);

	// Missing directive: unsandboxed appends '*', sandboxed keeps base as-is.
	assert.equal(
		focusAllow('camera *', makeFrame({ sandbox: null })),
		'camera *; focus-without-user-activation *',
	);
	assert.equal(
		focusAllow('', makeFrame({ sandbox: null })),
		'focus-without-user-activation *',
	);
	assert.equal(
		focusAllow('camera *', makeFrame({ sandbox: 'allow-scripts' })),
		'camera *',
	);

	// Case-sensitive directive name: uppercase does not match.
	assert.equal(
		focusAllow("FOCUS-WITHOUT-USER-ACTIVATION 'none'", makeFrame()),
		"FOCUS-WITHOUT-USER-ACTIVATION 'none'; focus-without-user-activation *",
	);
});

test('focusAllow evaluates allowlists, unrecognized tokens, pool mode, and in-place replacement', async () => {
	const { focusAllow } = await bundleAndImport('src/inject/dom/focusAllow.ts');

	// Empty allowlist acts as 'src' (granted).
	assert.equal(
		focusAllow('focus-without-user-activation', makeFrame()),
		"focus-without-user-activation 'src'",
	);

	// '*' grants '*' even for opaque target.
	assert.equal(
		focusAllow(
			'focus-without-user-activation *',
			makeFrame({ target: null, pool: false }),
		),
		'focus-without-user-activation *',
	);

	// 'self' grants same-origin, denies cross-origin and opaque.
	assert.equal(
		focusAllow("focus-without-user-activation 'self'", makeFrame()),
		"focus-without-user-activation 'src'",
	);
	assert.equal(
		focusAllow(
			"focus-without-user-activation 'self'",
			makeFrame({ target: 'https://b.test' }),
		),
		"focus-without-user-activation 'none'",
	);
	assert.equal(
		focusAllow(
			"focus-without-user-activation 'self'",
			makeFrame({ target: null }),
		),
		"focus-without-user-activation 'none'",
	);

	// Explicit origin + unrecognized tokens kept outside pool mode.
	assert.equal(
		focusAllow(
			'camera *; focus-without-user-activation https://a.test https://*.wild.test blob:x; microphone *',
			makeFrame(),
		),
		"camera *; focus-without-user-activation https://*.wild.test blob:x 'src'; microphone *",
	);

	// Pool mode strips unrecognized tokens and emits '*' when granted or 'none' when denied.
	assert.equal(
		focusAllow(
			'focus-without-user-activation https://a.test https://*.wild.test',
			makeFrame({ pool: true }),
		),
		'focus-without-user-activation *',
	);
	assert.equal(
		focusAllow(
			'focus-without-user-activation https://b.test https://*.wild.test',
			makeFrame({ pool: true }),
		),
		"focus-without-user-activation 'none'",
	);

	// Separate base string inserts directive when absent from base.
	assert.equal(
		focusAllow(
			"focus-without-user-activation 'none'",
			makeFrame({ base: 'fullscreen *' }),
		),
		"fullscreen *; focus-without-user-activation 'none'",
	);
});
