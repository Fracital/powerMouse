import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/focusAllow.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('focusAllow fast path parses directive boundaries, whitespace, wildcards, and prefix non-matches', async () => {
	const { focusAllow } = await loadModule();
	const frame = {
		target: 'https://a.example',
		self: 'https://self.example',
		pool: false,
	};

	// Miss without feature directive passes through unchanged
	assert.equal(
		focusAllow("camera 'self'; microphone 'none'", frame),
		"camera 'self'; microphone 'none'",
	);

	// Exact 'none' directive stays 'none'
	assert.equal(
		focusAllow(
			"camera 'self'; focus-without-user-activation 'none'; fullscreen *",
			frame,
		),
		"camera 'self'; focus-without-user-activation 'none'; fullscreen *",
	);

	// Matching origin grants 'src'
	assert.equal(
		focusAllow(
			"focus-without-user-activation 'self' https://a.example https://b.example",
			frame,
		),
		"focus-without-user-activation 'src'",
	);

	// Prefix directive name does not shadow the real directive
	assert.equal(
		focusAllow(
			"focus-without-user-activation-extra 'self'; focus-without-user-activation *",
			frame,
		),
		"focus-without-user-activation-extra 'self'; focus-without-user-activation *",
	);

	// Tabs and newlines delimit tokens inside the directive
	assert.equal(
		focusAllow(
			"focus-without-user-activation\t'self'\nhttps://a.example",
			frame,
		),
		"focus-without-user-activation 'src'",
	);

	// Bare directive with no allowlist defaults to 'src'
	assert.equal(
		focusAllow('focus-without-user-activation', frame),
		"focus-without-user-activation 'src'",
	);
});
