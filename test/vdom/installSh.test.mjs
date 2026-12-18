import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	generateBashCompletion,
	generateFishCompletion,
	generatePowershellCompletion,
	generateZshCompletion,
	STOMP_CLI_VERSION,
} from '../../dist/stomp-cli.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const installScript = path.join(repoRoot, 'install.sh');
const installPs1Script = path.join(repoRoot, 'install.ps1');
const builtCli = path.join(repoRoot, 'dist/stomp-cli.mjs');

function packTestTarball(workDir, version = '4.2.0-nightly.test.1') {
	const stageRoot = path.join(workDir, 'pack-stage');
	const pkgDir = path.join(stageRoot, 'package');
	const distDir = path.join(pkgDir, 'dist');
	fs.mkdirSync(distDir, { recursive: true });
	fs.writeFileSync(
		path.join(pkgDir, 'package.json'),
		JSON.stringify(
			{
				name: '@sysce/stomp',
				version,
				type: 'module',
				bin: { stomp: './dist/stomp-cli.mjs' },
			},
			null,
			2,
		),
	);
	fs.copyFileSync(builtCli, path.join(distDir, 'stomp-cli.mjs'));

	const lowererWasm = path.join(repoRoot, 'dist/lowerer.wasm');
	const scopedCssWasm = path.join(repoRoot, 'dist/scopedCss.wasm');
	if (fs.existsSync(lowererWasm)) {
		fs.copyFileSync(lowererWasm, path.join(distDir, 'lowerer.wasm'));
	}
	if (fs.existsSync(scopedCssWasm)) {
		fs.copyFileSync(scopedCssWasm, path.join(distDir, 'scopedCss.wasm'));
	}

	const tgzPath = path.join(workDir, `stomp-${version}.tgz`);
	execFileSync('tar', ['-czf', tgzPath, '-C', stageRoot, 'package']);
	const tgzBytes = fs.readFileSync(tgzPath);
	const sha256 = createHash('sha256').update(tgzBytes).digest('hex');
	const sha1 = createHash('sha1').update(tgzBytes).digest('hex');
	return { tgzPath, tgzBytes, sha256, sha1, version };
}

test('install.sh passes POSIX sh -n (and dash -n when available) syntax validation', () => {
	assert.equal(fs.existsSync(installScript), true);
	const stat = fs.statSync(installScript);
	assert.ok((stat.mode & 0o111) !== 0, 'install.sh should be executable');

	const shRes = spawnSync('sh', ['-n', installScript], { encoding: 'utf8' });
	assert.equal(shRes.status, 0, `sh -n failed: ${shRes.stderr}`);

	const dashCheck = spawnSync('sh', ['-c', 'command -v dash'], {
		encoding: 'utf8',
	});
	if (dashCheck.status === 0 && dashCheck.stdout.trim()) {
		const dashRes = spawnSync('dash', ['-n', installScript], {
			encoding: 'utf8',
		});
		assert.equal(dashRes.status, 0, `dash -n failed: ${dashRes.stderr}`);
	}

	const helpRes = spawnSync('sh', [installScript, '--help'], {
		encoding: 'utf8',
	});
	assert.equal(helpRes.status, 0, `--help failed: ${helpRes.stderr}`);
	assert.match(helpRes.stdout, /stomp CLI installer/);
	assert.match(helpRes.stdout, /--version/);
	assert.match(helpRes.stdout, /--standalone-node/);
});

test('install.sh installs from file:// tarball into isolated HOME and verifies stomp --version/-v/--help/-h', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-install-file-'));
	try {
		const { tgzPath, sha256, version } = packTestTarball(
			tmpDir,
			'4.2.0-nightly.20261217.gabcdef0',
		);
		const fakeHome = path.join(tmpDir, 'home');
		const stompHome = path.join(fakeHome, '.stomp');
		const binDir = path.join(fakeHome, '.local', 'bin');
		fs.mkdirSync(fakeHome, { recursive: true });

		const installRes = spawnSync('sh', [installScript], {
			cwd: tmpDir,
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: fakeHome,
				STOMP_HOME: stompHome,
				STOMP_BIN_DIR: binDir,
				STOMP_TARBALL_URL: `file://${tgzPath}`,
				STOMP_TARBALL_SHA256: sha256,
			},
		});
		assert.equal(
			installRes.status,
			0,
			`install.sh failed:\nstdout: ${installRes.stdout}\nstderr: ${installRes.stderr}`,
		);
		assert.match(installRes.stdout, /Installed stomp/);

		const installedBin = path.join(binDir, 'stomp');
		assert.equal(fs.existsSync(installedBin), true);

		const bashCompletionFile = path.join(
			fakeHome,
			'.local',
			'share',
			'bash-completion',
			'completions',
			'stomp',
		);
		assert.equal(fs.existsSync(bashCompletionFile), true);
		const bashrcPath = path.join(fakeHome, '.bashrc');
		assert.equal(fs.existsSync(bashrcPath), true);
		assert.match(
			fs.readFileSync(bashrcPath, 'utf8'),
			/# >>> stomp bash completion >>>/,
		);

		for (const flag of ['--version', '-v']) {
			const verRes = spawnSync(installedBin, [flag], {
				cwd: fakeHome,
				encoding: 'utf8',
				env: { ...process.env, HOME: fakeHome },
			});
			assert.equal(verRes.status, 0, `${flag} failed: ${verRes.stderr}`);
			assert.equal(verRes.stdout.trim(), version);
		}

		const jsonVerRes = spawnSync(installedBin, ['--version', '--json'], {
			cwd: fakeHome,
			encoding: 'utf8',
			env: { ...process.env, HOME: fakeHome },
		});
		assert.equal(jsonVerRes.status, 0);
		const parsedJson = JSON.parse(jsonVerRes.stdout);
		assert.equal(parsedJson.name, 'stomp');
		assert.equal(parsedJson.version, version);

		for (const flag of ['--help', '-h']) {
			const helpRes = spawnSync(installedBin, [flag], {
				cwd: fakeHome,
				encoding: 'utf8',
				env: { ...process.env, HOME: fakeHome },
			});
			assert.equal(helpRes.status, 0, `${flag} failed: ${helpRes.stderr}`);
			assert.match(helpRes.stdout, /Usage:/);
			assert.match(helpRes.stdout, /stomp \[open\]/);
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('install.sh resolves registry metadata over HTTP and bootstraps portable Node when requested', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-install-http-'));
	let server = null;
	try {
		const { tgzBytes, sha1, version } = packTestTarball(
			tmpDir,
			`${STOMP_CLI_VERSION}-nightly.http`,
		);

		// Build a minimal fake portable Node tarball wrapping the host's real node binary
		// so we exercise the full Node download + SHASUMS256.txt verification + extraction path offline!
		const unameS = execFileSync('uname', ['-s'], { encoding: 'utf8' })
			.trim()
			.toLowerCase();
		const rawArch = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
		const nodeArch =
			rawArch === 'x86_64' || rawArch === 'amd64' ? 'x64' : 'arm64';
		const fakeNodeVer = 'v22.14.0';
		const nodeStem = `node-${fakeNodeVer}-${unameS}-${nodeArch}`;
		const nodeStage = path.join(tmpDir, 'node-stage', nodeStem, 'bin');
		fs.mkdirSync(nodeStage, { recursive: true });
		fs.writeFileSync(
			path.join(nodeStage, 'node'),
			`#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
		);
		fs.chmodSync(path.join(nodeStage, 'node'), 0o755);

		const hasXz =
			unameS === 'linux' &&
			spawnSync('sh', ['-c', 'command -v xz'], { encoding: 'utf8' }).status ===
				0;
		const nodeExt = hasXz ? 'tar.xz' : 'tar.gz';
		const nodeArchiveName = `${nodeStem}.${nodeExt}`;
		const nodeArchivePath = path.join(tmpDir, nodeArchiveName);
		execFileSync('tar', [
			hasXz ? '-cJf' : '-czf',
			nodeArchivePath,
			'-C',
			path.join(tmpDir, 'node-stage'),
			nodeStem,
		]);
		const nodeArchiveBytes = fs.readFileSync(nodeArchivePath);
		const nodeSha256 = createHash('sha256')
			.update(nodeArchiveBytes)
			.digest('hex');
		const shasumsText = `${nodeSha256}  ${nodeArchiveName}\n`;

		const installBytes = fs.readFileSync(installScript);

		server = http.createServer((req, res) => {
			const baseUrl = `http://127.0.0.1:${server.address().port}`;
			if (req.url === '/install.sh') {
				res.writeHead(200, {
					'content-type': 'text/x-shellscript; charset=utf-8',
				});
				res.end(installBytes);
				return;
			}
			if (req.url === '/registry/@sysce/stomp/nightly') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						name: '@sysce/stomp',
						version,
						dist: {
							tarball: `${baseUrl}/registry/-/stomp.tgz`,
							shasum: sha1,
						},
					}),
				);
				return;
			}
			if (req.url === '/registry/-/stomp.tgz') {
				res.writeHead(200, { 'content-type': 'application/octet-stream' });
				res.end(tgzBytes);
				return;
			}
			if (req.url === `/node/${fakeNodeVer}/${nodeArchiveName}`) {
				res.writeHead(200, { 'content-type': 'application/octet-stream' });
				res.end(nodeArchiveBytes);
				return;
			}
			if (req.url === `/node/${fakeNodeVer}/SHASUMS256.txt`) {
				res.writeHead(200, { 'content-type': 'text/plain' });
				res.end(shasumsText);
				return;
			}
			res.writeHead(404);
			res.end('not found');
		});

		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', resolve);
		});
		const port = server.address().port;
		const baseUrl = `http://127.0.0.1:${port}`;

		const fakeHome = path.join(tmpDir, 'home');
		const stompHome = path.join(fakeHome, '.stomp');
		const binDir = path.join(fakeHome, 'custom-bin');
		fs.mkdirSync(fakeHome, { recursive: true });

		// Simulate `curl -fsSL .../install.sh | sh -s -- --standalone-node --bin-dir ...`
		const pipeCmd = `curl -fsSL "${baseUrl}/install.sh" | sh -s -- --standalone-node --bin-dir "${binDir}"`;
		const pipeRes = await new Promise((resolve, reject) => {
			const child = spawn('sh', ['-c', pipeCmd], {
				cwd: tmpDir,
				env: {
					...process.env,
					HOME: fakeHome,
					STOMP_HOME: stompHome,
					STOMP_REGISTRY: `${baseUrl}/registry`,
					STOMP_NODE_MIRROR: `${baseUrl}/node`,
					STOMP_NODE_VERSION: fakeNodeVer,
				},
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk) => {
				stdout += String(chunk);
			});
			child.stderr.on('data', (chunk) => {
				stderr += String(chunk);
			});
			child.once('error', reject);
			child.once('close', (status) => resolve({ status, stdout, stderr }));
		});
		assert.equal(
			pipeRes.status,
			0,
			`curl | sh failed:\nstdout: ${pipeRes.stdout}\nstderr: ${pipeRes.stderr}`,
		);
		assert.match(pipeRes.stdout, /Downloading portable Node\.js/);
		assert.match(pipeRes.stdout, /Installed stomp/);

		const portableNode = path.join(stompHome, 'node', 'bin', 'node');
		assert.equal(fs.existsSync(portableNode), true);

		const installedBin = path.join(binDir, 'stomp');
		assert.equal(fs.existsSync(installedBin), true);

		// Execute with system node stripped from PATH to confirm portable runtime works standalone!
		const verRes = spawnSync(installedBin, ['--version'], {
			cwd: fakeHome,
			encoding: 'utf8',
			env: {
				HOME: fakeHome,
				PATH: '/bin:/usr/bin',
			},
		});
		assert.equal(verRes.status, 0, `stomp --version failed: ${verRes.stderr}`);
		assert.equal(verRes.stdout.trim(), version);

		// Verify checksum tamper rejection
		const badRes = await new Promise((resolve, reject) => {
			const child = spawn('sh', [installScript], {
				cwd: tmpDir,
				env: {
					...process.env,
					HOME: fakeHome,
					STOMP_HOME: path.join(tmpDir, 'bad-home'),
					STOMP_BIN_DIR: path.join(tmpDir, 'bad-bin'),
					STOMP_TARBALL_URL: `${baseUrl}/registry/-/stomp.tgz`,
					STOMP_TARBALL_SHA256: '0'.repeat(64),
				},
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk) => {
				stdout += String(chunk);
			});
			child.stderr.on('data', (chunk) => {
				stderr += String(chunk);
			});
			child.once('error', reject);
			child.once('close', (status) => resolve({ status, stdout, stderr }));
		});
		assert.notEqual(badRes.status, 0, 'tampered SHA-256 must fail');
		assert.match(badRes.stderr, /SHA-256 mismatch/);
	} finally {
		if (server) {
			await new Promise((resolve) => server.close(resolve));
		}
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('install.sh covers cross-platform OS/arch detection, pinned v22.14.0 SHA-256s, and completions', () => {
	const src = fs.readFileSync(installScript, 'utf8');
	assert.equal(/[\u2013\u2014]/.test(src), false, 'no em/en dashes');

	for (const pattern of [
		/MINGW\*\|MSYS\*\|CYGWIN\*/,
		/FreeBSD\|freebsd\|OpenBSD\|openbsd/,
		/sysctl\.proc_translated/,
		/armv7l/,
		/microsoft/,
		/--prefix/,
		/--no-completions/,
		/STOMP_INSTALL_DIR/,
		/STOMP_NO_COMPLETIONS/,
		/completion bash --install --prefix/,
		/stomp\.cmd/,
		/certutil/,
	]) {
		assert.match(src, pattern, `install.sh missing ${pattern}`);
	}

	const expectedSha256s = [
		'69b09dba5c8dcb05c4e4273a4340db1005abeafe3927efda2bc5b249e80437ec', // linux-x64 tar.xz
		'08bfbf538bad0e8cbb0269f0173cca28d705874a67a22f60b57d99dc99e30050', // linux-arm64 tar.xz
		'32804b6d7fca03e668765e91ea892dd329ff928d02e6c61d4b3b3c4afac178c6', // linux-armv7l tar.xz
		'6698587713ab565a94a360e091df9f6d91c8fadda6d00f0cf6526e9b40bed250', // darwin-x64 tar.gz
		'e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42', // darwin-arm64 tar.gz
		'55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217', // win-x64 zip
		'2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22', // win-arm64 zip
	];
	for (const sha of expectedSha256s) {
		assert.ok(src.includes(sha), `install.sh missing Node v22.14.0 SHA ${sha}`);
	}
});

test('install.ps1 covers PowerShell 5.1+ TLS 1.2, arch, SHA-256, shims, PATH, and completions', () => {
	assert.equal(fs.existsSync(installPs1Script), true);
	const src = fs.readFileSync(installPs1Script, 'utf8');
	assert.equal(/[\u2013\u2014]/.test(src), false, 'no em/en dashes');

	for (const pattern of [
		/SecurityProtocolType\]::Tls12/,
		/OSArchitecture/,
		/PROCESSOR_ARCHITECTURE/,
		/Get-FileHash/,
		/55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217/,
		/2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22/,
		/stomp\.cmd/,
		/stomp\.ps1/,
		/SetEnvironmentVariable\('Path',.*'User'\)/,
		/completion powershell/,
		/\$PROFILE/,
		/STOMP_NO_COMPLETIONS/,
		/--version/,
	]) {
		assert.match(src, pattern, `install.ps1 missing ${pattern}`);
	}
});

function runBashCompletionCase(scriptText, wordsExpr, cword, cwd = repoRoot) {
	const bashCmd = [
		scriptText,
		`COMP_WORDS=${wordsExpr}`,
		`COMP_CWORD=${cword}`,
		'_stomp_completions',
		'printf "%s\\n" "${COMPREPLY[@]}"',
	].join('\n');
	const res = spawnSync('bash', ['-c', bashCmd], {
		cwd,
		encoding: 'utf8',
	});
	assert.equal(res.status, 0, `bash failed: ${res.stderr}`);
	return res.stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
}

test('stomp completion generators produce valid scripts and real bash completions work', () => {
	const bashScript = generateBashCompletion();
	assert.equal(
		/\b(declare\s+-A|mapfile|readarray)\b/.test(bashScript),
		false,
		'bash completion must stay Bash 3.2+ compatible',
	);
	assert.match(bashScript, /complete -F _stomp_completions stomp/);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-comp-syntax-'));
	try {
		const compPath = path.join(tmpDir, 'stomp.bash');
		fs.writeFileSync(compPath, bashScript);
		const syntaxRes = spawnSync('bash', ['-n', compPath], { encoding: 'utf8' });
		assert.equal(syntaxRes.status, 0, `bash -n failed: ${syntaxRes.stderr}`);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	const topReplies = runBashCompletionCase(bashScript, "(stomp '')", 1);
	for (const expected of [
		'open',
		'screenshot',
		'eval',
		'bench',
		'runtime',
		'hosts',
		'listeners',
		'install',
		'completion',
		'completions',
		'test',
		'suite',
		'driver',
		'check',
		'run',
		'dev',
		'fetch',
		'help',
		'version',
		'-h',
		'--help',
		'-v',
		'--version',
	]) {
		assert.ok(
			topReplies.includes(expected),
			`top-level completion missing ${expected}: ${JSON.stringify(topReplies)}`,
		);
	}

	const benchFlagReplies = runBashCompletionCase(
		bashScript,
		'(stomp bench --en)',
		2,
	);
	assert.deepEqual(benchFlagReplies, ['--engine']);

	const runModeEqReplies = runBashCompletionCase(
		bashScript,
		'(stomp run --mode=)',
		2,
	);
	assert.deepEqual(runModeEqReplies, [
		'--mode=tiered',
		'--mode=bytecode',
		'--mode=native',
	]);

	const runModeSplitReplies = runBashCompletionCase(
		bashScript,
		"(stomp run --mode = '')",
		4,
	);
	assert.deepEqual(runModeSplitReplies, ['tiered', 'bytecode', 'native']);

	const hostsReplies = runBashCompletionCase(bashScript, '(stomp hosts a)', 2);
	assert.deepEqual(hostsReplies, ['add']);

	const compShellReplies = runBashCompletionCase(
		bashScript,
		'(stomp completion b)',
		2,
	);
	assert.deepEqual(compShellReplies, ['bash']);

	const suiteReplies = runBashCompletionCase(
		bashScript,
		"(stomp suite '')",
		2,
		repoRoot,
	);
	assert.ok(
		suiteReplies.includes('abort'),
		`expected suite completion to include abort: ${JSON.stringify(suiteReplies)}`,
	);

	assert.match(generateZshCompletion(), /#compdef stomp/);
	assert.match(generateFishCompletion(), /complete -c stomp/);
	assert.match(
		generatePowershellCompletion(),
		/Register-ArgumentCompleter -Native/,
	);
});

test('stomp completion bash --install --prefix is idempotent in isolated HOME', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-comp-install-'));
	try {
		const fakeHome = path.join(tmpDir, 'home');
		const prefixDir = path.join(tmpDir, 'prefix');
		fs.mkdirSync(fakeHome, { recursive: true });

		for (const extraArgs of [[], ['--json']]) {
			const res = spawnSync(
				process.execPath,
				[
					builtCli,
					'completion',
					'bash',
					'--install',
					'--prefix',
					prefixDir,
					...extraArgs,
				],
				{
					cwd: tmpDir,
					encoding: 'utf8',
					env: { ...process.env, HOME: fakeHome },
				},
			);
			assert.equal(
				res.status,
				0,
				`completion install failed: ${res.stderr}\n${res.stdout}`,
			);
			if (extraArgs.includes('--json')) {
				const parsed = JSON.parse(res.stdout);
				assert.equal(parsed.ok, true);
				assert.equal(parsed.shell, 'bash');
				assert.equal(
					parsed.completionPath,
					path.join(
						prefixDir,
						'share',
						'bash-completion',
						'completions',
						'stomp',
					),
				);
			}
		}

		const compFile = path.join(
			prefixDir,
			'share',
			'bash-completion',
			'completions',
			'stomp',
		);
		assert.equal(fs.existsSync(compFile), true);
		const syntaxRes = spawnSync('bash', ['-n', compFile], { encoding: 'utf8' });
		assert.equal(
			syntaxRes.status,
			0,
			`installed file invalid: ${syntaxRes.stderr}`,
		);

		const bashrcPath = path.join(fakeHome, '.bashrc');
		assert.equal(fs.existsSync(bashrcPath), true);
		const bashrcText = fs.readFileSync(bashrcPath, 'utf8');
		const startMatches = bashrcText.match(/# >>> stomp bash completion >>>/g);
		const endMatches = bashrcText.match(/# <<< stomp bash completion <<</g);
		assert.equal(startMatches?.length, 1);
		assert.equal(endMatches?.length, 1);

		const fakeHomeNoRc = path.join(tmpDir, 'home-no-rc');
		const prefixNoRc = path.join(tmpDir, 'prefix-no-rc');
		fs.mkdirSync(fakeHomeNoRc, { recursive: true });
		const noRcRes = spawnSync(
			process.execPath,
			[builtCli, 'completion', 'bash', '--install', '--prefix', prefixNoRc],
			{
				cwd: tmpDir,
				encoding: 'utf8',
				env: {
					...process.env,
					HOME: fakeHomeNoRc,
					STOMP_NO_COMPLETIONS: '1',
				},
			},
		);
		assert.equal(noRcRes.status, 0, noRcRes.stderr);
		assert.equal(
			fs.existsSync(
				path.join(
					prefixNoRc,
					'share',
					'bash-completion',
					'completions',
					'stomp',
				),
			),
			true,
		);
		assert.equal(fs.existsSync(path.join(fakeHomeNoRc, '.bashrc')), false);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
