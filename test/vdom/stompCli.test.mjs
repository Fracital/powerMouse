import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	buildWebviewCommand,
	parseFlags,
	resolveRepoRoot,
	resolveWebviewBinary,
	runCli,
	STOMP_CLI_VERSION,
} from '../../dist/stomp-cli.mjs';

function makeCaptureIO(overrides = {}) {
	let stdout = '';
	let stderr = '';
	return {
		io: {
			stdout(text) {
				stdout += text;
			},
			stderr(text) {
				stderr += text;
			},
			cwd() {
				return overrides.cwd ?? process.cwd();
			},
			env: overrides.env ?? { ...process.env },
		},
		get stdout() {
			return stdout;
		},
		get stderr() {
			return stderr;
		},
	};
}

test('parseFlags parses value flags, =syntax, booleans, and -- terminator', () => {
	const parsed = parseFlags([
		'home',
		'--out',
		'shot.png',
		'--width=1280',
		'--height',
		'800',
		'--wait-ms',
		'250',
		'--wait-selector',
		'#uptime',
		'--timeout-ms=15000',
		'--server',
		'http://127.0.0.1:8080',
		'--rounds',
		'4',
		'--engine',
		'shadow',
		'--filter',
		'stompCli',
		'--worker',
		'--webview',
		'--json',
		'--',
		'--literal-arg',
	]);
	assert.deepEqual(parsed.positional, ['home', '--literal-arg']);
	assert.equal(parsed.flags.get('out'), 'shot.png');
	assert.equal(parsed.flags.get('width'), '1280');
	assert.equal(parsed.flags.get('height'), '800');
	assert.equal(parsed.flags.get('wait-ms'), '250');
	assert.equal(parsed.flags.get('wait-selector'), '#uptime');
	assert.equal(parsed.flags.get('timeout-ms'), '15000');
	assert.equal(parsed.flags.get('server'), 'http://127.0.0.1:8080');
	assert.equal(parsed.flags.get('rounds'), '4');
	assert.equal(parsed.flags.get('engine'), 'shadow');
	assert.equal(parsed.flags.get('filter'), 'stompCli');
	assert.equal(parsed.flags.get('worker'), true);
	assert.equal(parsed.flags.get('webview'), true);
	assert.equal(parsed.flags.get('json'), true);
});

test('parseFlags accepts negative expressions for --js and short -h/-v flags', () => {
	const jsParsed = parseFlags(['--js', '-1 + 43']);
	assert.equal(jsParsed.flags.get('js'), '-1 + 43');

	const shortParsed = parseFlags(['-h', '-v']);
	assert.equal(shortParsed.flags.get('help'), true);
	assert.equal(shortParsed.flags.get('version'), true);
});

test('resolveRepoRoot finds repository root even when cwd is outside repo', () => {
	const root = resolveRepoRoot(os.tmpdir(), {});
	assert.ok(root, 'expected repo root to be resolved');
	assert.equal(fs.existsSync(path.join(root, 'package.json')), true);
	assert.equal(fs.existsSync(path.join(root, 'demo/server.js')), true);
});

test('resolveWebviewBinary respects STOMP_WEBVIEW_BIN override and finds repo binary from any cwd', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cli-bin-'));
	try {
		const fakeBin = path.join(tmpDir, 'fake-webview');
		fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
		const overrideRes = resolveWebviewBinary({
			cwd: tmpDir,
			env: { STOMP_WEBVIEW_BIN: fakeBin },
			autoBuild: false,
		});
		assert.equal(overrideRes.binaryPath, fakeBin);
		assert.equal(overrideRes.rebuilt, false);

		const repoRes = resolveWebviewBinary({
			cwd: tmpDir,
			env: {},
			autoBuild: false,
		});
		const repoRoot = resolveRepoRoot(tmpDir, {});
		const expectedBin = path.join(
			repoRoot,
			'native/stomp-webview/stomp-webview',
		);
		if (fs.existsSync(expectedBin)) {
			assert.equal(repoRes.binaryPath, expectedBin);
		} else {
			assert.ok(repoRes.checked.includes(expectedBin));
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('buildWebviewCommand wraps with xvfb-run -a only when headless on Linux with no display', () => {
	const wrapped = buildWebviewCommand(
		'/bin/stomp-webview',
		['--url', 'about:blank'],
		{
			headless: true,
			env: {},
			platform: 'linux',
		},
	);
	assert.equal(wrapped.command, 'xvfb-run');
	assert.deepEqual(wrapped.args, [
		'-a',
		'/bin/stomp-webview',
		'--url',
		'about:blank',
	]);

	const withDisplay = buildWebviewCommand(
		'/bin/stomp-webview',
		['--url', 'about:blank'],
		{
			headless: true,
			env: { DISPLAY: ':0' },
			platform: 'linux',
		},
	);
	assert.equal(withDisplay.command, '/bin/stomp-webview');
	assert.deepEqual(withDisplay.args, ['--url', 'about:blank']);

	const withWayland = buildWebviewCommand(
		'/bin/stomp-webview',
		['--url', 'about:blank'],
		{
			headless: true,
			env: { WAYLAND_DISPLAY: 'wayland-0' },
			platform: 'linux',
		},
	);
	assert.equal(withWayland.command, '/bin/stomp-webview');

	const interactive = buildWebviewCommand(
		'/bin/stomp-webview',
		['--url', 'about:blank'],
		{
			headless: false,
			env: {},
			platform: 'linux',
		},
	);
	assert.equal(interactive.command, '/bin/stomp-webview');

	const macos = buildWebviewCommand(
		'/bin/stomp-webview',
		['--url', 'about:blank'],
		{
			headless: true,
			env: {},
			platform: 'darwin',
		},
	);
	assert.equal(macos.command, '/bin/stomp-webview');
});

test('help, version, and argument validation subcommands return expected exit codes', async () => {
	const helpCap = makeCaptureIO();
	assert.equal(await runCli(['help'], helpCap.io), 0);
	assert.match(helpCap.stdout, /stomp screenshot/);
	assert.match(helpCap.stdout, /stomp eval/);
	assert.match(helpCap.stdout, /stomp bench/);
	assert.match(helpCap.stdout, /stomp test/);
	assert.match(helpCap.stdout, /stomp check/);

	const verCap = makeCaptureIO();
	assert.equal(await runCli(['--version'], verCap.io), 0);
	assert.equal(verCap.stdout.trim(), STOMP_CLI_VERSION);

	const unknownCap = makeCaptureIO();
	assert.equal(await runCli(['nonexistent-cmd'], unknownCap.io), 1);
	assert.match(unknownCap.stderr, /Unknown command: nonexistent-cmd/);

	const badShot = makeCaptureIO();
	assert.equal(await runCli(['screenshot'], badShot.io), 1);
	assert.match(badShot.stderr, /Usage: stomp screenshot/);

	const badEval = makeCaptureIO();
	assert.equal(await runCli(['eval'], badEval.io), 1);
	assert.match(badEval.stderr, /Usage: stomp eval/);
});

test('live stomp-webview eval, screenshot, and PowerMouse home smoke verification', async (t) => {
	const resolved = resolveWebviewBinary({ autoBuild: false });
	if (!resolved.binaryPath) {
		t.skip('native/stomp-webview/stomp-webview is not built yet');
		return;
	}

	const dataUrl =
		'data:text/html,' +
		encodeURIComponent(
			'<!doctype html><html><body><h1 id="msg">Stomp WebView OK</h1></body></html>',
		);

	// 1. Direct eval on a data: URL
	const evalCap = makeCaptureIO();
	const evalCode = await runCli(
		[
			'eval',
			dataUrl,
			'--js',
			'document.querySelector("#msg").textContent',
			'--wait-ms',
			'50',
		],
		evalCap.io,
	);
	assert.equal(evalCode, 0, `eval failed: ${evalCap.stderr}`);
	assert.equal(JSON.parse(evalCap.stdout.trim()), 'Stomp WebView OK');

	// 2. Direct screenshot on a data: URL
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cli-shot-'));
	const shotPath = path.join(tmpDir, 'probe.png');
	try {
		const shotCap = makeCaptureIO();
		const shotCode = await runCli(
			[
				'screenshot',
				dataUrl,
				'--out',
				shotPath,
				'--width',
				'400',
				'--height',
				'300',
				'--wait-ms',
				'50',
			],
			shotCap.io,
		);
		assert.equal(shotCode, 0, `screenshot failed: ${shotCap.stderr}`);
		assert.equal(fs.existsSync(shotPath), true);
		const pngBytes = fs.readFileSync(shotPath);
		assert.ok(pngBytes.length > 100, 'PNG file should be non-empty');
		// Verify PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
		assert.deepEqual(
			Array.from(pngBytes.subarray(0, 8)),
			[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	// 3. Live ephemeral PowerMouse home eval smoke test
	const pmCap = makeCaptureIO();
	const pmCode = await runCli(
		[
			'eval',
			'home',
			'--wait-selector',
			'#uptime',
			'--wait-ms',
			'200',
			'--js',
			`(async () => {
				const deadline = performance.now() + 5000;
				while (performance.now() < deadline) {
					const t = (document.getElementById('uptime')?.textContent || '').trim();
					if (t && t !== '\\u2026' && t !== '...') break;
					await new Promise((r) => setTimeout(r, 40));
				}
				return {
					title: document.title,
					uptime: (document.getElementById('uptime')?.textContent || '').trim(),
					hasMenu: Boolean(document.querySelector('#pmMenu, #settingsMenu')),
					hasCommitList: Boolean(document.getElementById('commitList')),
				};
			})()`,
		],
		pmCap.io,
	);
	assert.equal(pmCode, 0, `PowerMouse eval failed: ${pmCap.stderr}`);
	const pmResult = JSON.parse(pmCap.stdout.trim());
	assert.equal(pmResult.title, 'powerMouse');
	assert.ok(
		pmResult.uptime.length > 0 && pmResult.uptime !== '\u2026',
		`expected hydrated uptime, got "${pmResult.uptime}"`,
	);
	assert.equal(pmResult.hasMenu, true);
	assert.equal(pmResult.hasCommitList, true);
});
