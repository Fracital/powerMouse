import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = resolve(__dirname, 'server.mjs');
const REPO_ROOT = resolve(__dirname, '..', '..');

class StdioMcpClient {
	constructor(framing = 'content-length') {
		this.framing = framing;
		this.proc = spawn(process.execPath, [SERVER_PATH], {
			cwd: REPO_ROOT,
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		this.buffer = Buffer.alloc(0);
		this.pending = new Map();
		this.nextId = 1;
		this.stderr = '';

		this.proc.stderr.on('data', (chunk) => {
			this.stderr += chunk.toString('utf8');
		});

		this.proc.stdout.on('data', (chunk) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.#drain();
		});
	}

	#drain() {
		if (this.framing === 'content-length') {
			while (this.buffer.length > 0) {
				const sepIdx = this.buffer.indexOf('\r\n\r\n');
				if (sepIdx === -1) break;
				const header = this.buffer.subarray(0, sepIdx).toString('ascii');
				const m = header.match(/content-length\s*:\s*(\d+)/i);
				if (!m) break;
				const len = Number.parseInt(m[1], 10);
				const bodyStart = sepIdx + 4;
				const bodyEnd = bodyStart + len;
				if (this.buffer.length < bodyEnd) break;
				const msg = JSON.parse(
					this.buffer.subarray(bodyStart, bodyEnd).toString('utf8'),
				);
				this.buffer = this.buffer.subarray(bodyEnd);
				this.#dispatch(msg);
			}
		} else {
			while (true) {
				const nl = this.buffer.indexOf(0x0a);
				if (nl === -1) break;
				const line = this.buffer.subarray(0, nl).toString('utf8').trim();
				this.buffer = this.buffer.subarray(nl + 1);
				if (!line) continue;
				this.#dispatch(JSON.parse(line));
			}
		}
	}

	#dispatch(msg) {
		const resolver = this.pending.get(msg.id);
		if (resolver) {
			this.pending.delete(msg.id);
			resolver(msg);
		}
	}

	#sendRaw(payload) {
		const json = JSON.stringify(payload);
		if (this.framing === 'content-length') {
			const bytes = Buffer.byteLength(json, 'utf8');
			this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
		} else {
			this.proc.stdin.write(`${json}\n`);
		}
	}

	notify(method, params) {
		this.#sendRaw({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
	}

	request(method, params) {
		const id = this.nextId++;
		return new Promise((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				rejectPromise(
					new Error(`Timed out waiting for ${method} (stderr: ${this.stderr})`),
				);
			}, 10000);
			this.pending.set(id, (msg) => {
				clearTimeout(timer);
				resolvePromise(msg);
			});
			this.#sendRaw({
				jsonrpc: '2.0',
				id,
				method,
				...(params ? { params } : {}),
			});
		});
	}

	async close() {
		this.proc.stdin.end();
		await new Promise((res) => {
			this.proc.once('exit', res);
			setTimeout(() => {
				this.proc.kill('SIGTERM');
				res();
			}, 2000);
		});
	}
}

describe('MDN MCP Server (Content-Length stdio framing)', () => {
	it('handles initialize, notifications/initialized, tools/list, and all 4 tools', async () => {
		const client = new StdioMcpClient('content-length');
		try {
			const init = await client.request('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: 'test-client', version: '1.0.0' },
			});
			assert.equal(init.jsonrpc, '2.0');
			assert.equal(init.result.protocolVersion, '2024-11-05');
			assert.equal(init.result.serverInfo.name, 'stomp-mdn-mcp');
			assert.ok(init.result.capabilities.tools);

			client.notify('notifications/initialized');

			const listRes = await client.request('tools/list');
			const toolNames = listRes.result.tools.map((t) => t.name).sort();
			assert.deepEqual(toolNames, [
				'mdn_audit_stomp',
				'mdn_get_interface',
				'mdn_search',
				'mdn_sweep_plan',
			]);

			// 1. mdn_search
			const searchRes = await client.request('tools/call', {
				name: 'mdn_search',
				arguments: { query: 'ShadowRoot', limit: 10 },
			});
			assert.equal(searchRes.result.isError, false);
			const searchData = JSON.parse(searchRes.result.content[0].text);
			assert.ok(searchData.results.length > 0);
			assert.equal(searchData.results[0].name, 'ShadowRoot');
			assert.equal(searchData.results[0].category, 'DOM');

			// 2. mdn_get_interface (case-insensitive lookup + member checks)
			const ifaceRes = await client.request('tools/call', {
				name: 'mdn_get_interface',
				arguments: { interface: 'SubtleCrypto' },
			});
			assert.equal(ifaceRes.result.isError, false);
			const ifaceData = JSON.parse(ifaceRes.result.content[0].text);
			assert.equal(ifaceData.interface, 'SubtleCrypto');
			assert.equal(ifaceData.category, 'WebCrypto');
			assert.ok(
				ifaceData.mdnUrl.startsWith(
					'https://developer.mozilla.org/en-US/docs/Web/API/',
				),
			);
			const memberNames = ifaceData.members.map((m) => m.name);
			assert.ok(memberNames.includes('digest'));
			assert.ok(memberNames.includes('encrypt'));
			assert.ok(memberNames.includes('sign'));

			// 3. mdn_audit_stomp
			const auditRes = await client.request('tools/call', {
				name: 'mdn_audit_stomp',
				arguments: {},
			});
			assert.equal(auditRes.result.isError, false);
			const auditData = JSON.parse(auditRes.result.content[0].text);
			assert.ok(auditData.totals.catalogInterfaces >= 1000);
			assert.ok(auditData.totals.scopedInterfaces >= 500);
			assert.ok(auditData.totals.implementedInterfaces >= 20);
			assert.ok(auditData.totals.interfaceCoveragePct > 0);
			assert.ok(auditData.totals.memberCoveragePct > 0);
			assert.ok(auditData.categories.length >= 10);
			assert.ok(auditData.scanned.cdpDomains.includes('DOM'));
			assert.ok(auditData.scanned.realmGlobals.includes('fetch'));

			// 4. mdn_sweep_plan
			const planRes = await client.request('tools/call', {
				name: 'mdn_sweep_plan',
				arguments: {},
			});
			assert.equal(planRes.result.isError, false);
			const planData = JSON.parse(planRes.result.content[0].text);
			assert.ok(planData.summaryByPriority.P0);
			assert.ok(planData.summaryByPriority.P1);
			assert.ok(planData.summaryByPriority.P2);
			assert.ok(planData.batches.some((b) => b.priority === 'P0'));
			assert.ok(planData.batches.some((b) => b.priority === 'P1'));
			assert.ok(planData.batches.some((b) => b.priority === 'P2'));

			// Error path: unknown interface returns isError: true with suggestions
			const badIface = await client.request('tools/call', {
				name: 'mdn_get_interface',
				arguments: { interface: 'NonExistentWebApiInterfaceXYZ' },
			});
			assert.equal(badIface.result.isError, true);
			const badData = JSON.parse(badIface.result.content[0].text);
			assert.ok(badData.error.includes('not found'));
		} finally {
			await client.close();
		}
	});
});

describe('MDN MCP Server (newline-delimited JSON-RPC framing)', () => {
	it('supports ndjson requests for initialize, tools/list, and tools/call', async () => {
		const client = new StdioMcpClient('ndjson');
		try {
			const init = await client.request('initialize', {
				protocolVersion: '2024-11-05',
			});
			assert.equal(init.result.serverInfo.name, 'stomp-mdn-mcp');

			const res = await client.request('tools/call', {
				name: 'mdn_get_interface',
				arguments: { interface: 'readableStream' },
			});
			assert.equal(res.result.isError, false);
			const data = JSON.parse(res.result.content[0].text);
			assert.equal(data.interface, 'ReadableStream');
			assert.equal(data.category, 'Streams');
			assert.ok(data.members.some((m) => m.name === 'getReader'));

			const p0Plan = await client.request('tools/call', {
				name: 'mdn_sweep_plan',
				arguments: { priority: 'P0' },
			});
			const p0Data = JSON.parse(p0Plan.result.content[0].text);
			assert.ok(p0Data.batches.length > 0);
			assert.ok(p0Data.batches.every((b) => b.priority === 'P0'));
		} finally {
			await client.close();
		}
	});
});
