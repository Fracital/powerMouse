import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STOMP_CLI_VERSION } from '../../dist/stomp-cli.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const installScript = path.join(repoRoot, 'install.sh');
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
