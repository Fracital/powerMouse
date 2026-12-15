#!/usr/bin/env node
/**
 * Self-contained Model Context Protocol (MCP) server for MDN Web APIs and
 * Stomp coverage auditing. Speaks JSON-RPC 2.0 over stdio with automatic
 * support for both Content-Length framed and newline-delimited messages.
 */
import { auditStompAgainstMdn, buildSweepPlan } from './audit.mjs';
import {
	getInterfaceDetails,
	listCategories,
	loadCatalog,
	searchCatalog,
} from './catalog.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
	name: 'stomp-mdn-mcp',
	version: '1.0.0',
};

const TOOLS = [
	{
		name: 'mdn_search',
		description:
			'Search MDN Web API interfaces, methods, properties, and events by keyword or category.',
		inputSchema: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					description:
						'Keyword or substring to search across MDN interfaces and members (e.g. "ShadowRoot", "querySelector", "WebTransport").',
				},
				category: {
					type: 'string',
					description:
						'Optional category filter (e.g. "DOM", "Events", "Fetch & Network", "CSSOM & Styling", "Streams", "WebCrypto").',
				},
				kind: {
					type: 'string',
					enum: ['all', 'interface', 'member', 'event', 'static', 'ctor'],
					description: 'Filter results by symbol kind (default: "all").',
				},
				baselineOnly: {
					type: 'boolean',
					description:
						'When true, only return cross-browser baseline APIs (Chrome + Firefox + Safari).',
				},
				limit: {
					type: 'integer',
					minimum: 1,
					maximum: 100,
					description: 'Maximum results to return (default: 25, max: 100).',
				},
			},
		},
	},
	{
		name: 'mdn_get_interface',
		description:
			'Return the full member list (methods, properties, events, static members, MDN URL, and compat status) for any MDN Web API interface.',
		inputSchema: {
			type: 'object',
			required: ['interface'],
			properties: {
				interface: {
					type: 'string',
					description:
						'Web API interface or global name (e.g. "Document", "Element", "Window", "ShadowRoot", "CSSStyleDeclaration", "Headers", "Request", "Response", "fetch", "Storage", "WebSocket", "WebTransport", "SubtleCrypto", "ReadableStream", "MutationObserver", "Performance").',
				},
				kind: {
					type: 'string',
					enum: ['all', 'member', 'event', 'static', 'ctor'],
					description: 'Optional member kind filter (default: "all").',
				},
				baselineOnly: {
					type: 'boolean',
					description:
						'When true, include only cross-browser baseline members.',
				},
				includeDeprecated: {
					type: 'boolean',
					description: 'Include deprecated members (default: true).',
				},
				includeExperimental: {
					type: 'boolean',
					description: 'Include experimental members (default: true).',
				},
			},
		},
	},
	{
		name: 'mdn_audit_stomp',
		description:
			'Scan src/{realm,vdom,devtools}/ against the MDN Web API catalog and return structured coverage percentages and prioritized missing APIs per category.',
		inputSchema: {
			type: 'object',
			properties: {
				category: {
					type: 'string',
					description: 'Optional category filter (substring match).',
				},
				baselineOnly: {
					type: 'boolean',
					description:
						'Scope audit to standard-track, non-deprecated, non-experimental baseline APIs (default: true).',
				},
				maxMissingPerCategory: {
					type: 'integer',
					minimum: 1,
					maximum: 50,
					description:
						'Maximum missing interfaces listed per category (default: 15).',
				},
			},
		},
	},
	{
		name: 'mdn_sweep_plan',
		description:
			'Aggregate missing MDN Web APIs and partial interface gaps in Stomp into actionable P0, P1, and P2 implementation batches.',
		inputSchema: {
			type: 'object',
			properties: {
				priority: {
					type: 'string',
					enum: ['P0', 'P1', 'P2'],
					description: 'Optional priority filter (P0, P1, or P2).',
				},
				baselineOnly: {
					type: 'boolean',
					description:
						'Scope plan to standard-track, non-deprecated, non-experimental baseline APIs (default: true).',
				},
			},
		},
	},
];

let catalogCache = null;
function getCatalog() {
	if (!catalogCache) {
		catalogCache = loadCatalog();
	}
	return catalogCache;
}

function handleToolCall(name, args = {}) {
	const catalog = getCatalog();
	switch (name) {
		case 'mdn_search': {
			const data = searchCatalog(catalog, args);
			if (!args.query && !args.category) {
				data.categories = listCategories(catalog);
			}
			return { data, isError: false };
		}
		case 'mdn_get_interface': {
			const data = getInterfaceDetails(catalog, args);
			return { data, isError: Boolean(data.error) };
		}
		case 'mdn_audit_stomp': {
			const data = auditStompAgainstMdn(catalog, args);
			return { data, isError: false };
		}
		case 'mdn_sweep_plan': {
			const data = buildSweepPlan(catalog, args);
			return { data, isError: false };
		}
		default:
			return {
				data: { error: `Unknown tool: ${name}` },
				isError: true,
			};
	}
}

function writeMessage(payload, framing) {
	const json = JSON.stringify(payload);
	if (framing === 'content-length') {
		const byteLength = Buffer.byteLength(json, 'utf8');
		process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
	} else {
		process.stdout.write(`${json}\n`);
	}
}

function handleRpcMessage(msg, framing) {
	if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
		writeMessage(
			{
				jsonrpc: '2.0',
				id: msg && 'id' in msg ? msg.id : null,
				error: { code: -32600, message: 'Invalid Request' },
			},
			framing,
		);
		return;
	}

	const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
	const method = msg.method;

	// Notifications have no id and expect no response.
	if (!hasId) {
		return;
	}

	const reply = (result) =>
		writeMessage({ jsonrpc: '2.0', id: msg.id, result }, framing);
	const replyError = (code, message) =>
		writeMessage(
			{ jsonrpc: '2.0', id: msg.id, error: { code, message } },
			framing,
		);

	try {
		switch (method) {
			case 'initialize': {
				const clientVersion =
					typeof msg.params?.protocolVersion === 'string'
						? msg.params.protocolVersion
						: PROTOCOL_VERSION;
				reply({
					protocolVersion: clientVersion,
					capabilities: {
						tools: { listChanged: false },
					},
					serverInfo: SERVER_INFO,
				});
				return;
			}
			case 'ping': {
				reply({});
				return;
			}
			case 'tools/list': {
				reply({ tools: TOOLS });
				return;
			}
			case 'tools/call': {
				const toolName = msg.params?.name;
				const toolArgs = msg.params?.arguments || {};
				if (typeof toolName !== 'string' || !toolName) {
					replyError(-32602, 'Invalid params: missing tool name');
					return;
				}
				const { data, isError } = handleToolCall(toolName, toolArgs);
				reply({
					content: [
						{
							type: 'text',
							text: JSON.stringify(data, null, 2),
						},
					],
					structuredContent: data,
					isError,
				});
				return;
			}
			default: {
				replyError(-32601, `Method not found: ${method}`);
				return;
			}
		}
	} catch (err) {
		replyError(
			-32603,
			err instanceof Error ? err.message : `Internal error: ${String(err)}`,
		);
	}
}

function startStdioServer() {
	let buffer = Buffer.alloc(0);

	const drain = () => {
		while (buffer.length > 0) {
			// Skip leading CR/LF/whitespace between messages.
			let start = 0;
			while (
				start < buffer.length &&
				(buffer[start] === 0x20 ||
					buffer[start] === 0x09 ||
					buffer[start] === 0x0d ||
					buffer[start] === 0x0a)
			) {
				start++;
			}
			if (start > 0) {
				buffer = buffer.subarray(start);
			}
			if (buffer.length === 0) break;

			// Detect Content-Length header framing vs newline-delimited JSON.
			const headPreview = buffer
				.subarray(0, Math.min(32, buffer.length))
				.toString('ascii');
			if (/^content-length\s*:/i.test(headPreview)) {
				let sepIdx = buffer.indexOf('\r\n\r\n');
				let sepLen = 4;
				if (sepIdx === -1) {
					sepIdx = buffer.indexOf('\n\n');
					sepLen = 2;
				}
				if (sepIdx === -1) break; // Wait for full header block.

				const headerText = buffer.subarray(0, sepIdx).toString('ascii');
				const match = headerText.match(/content-length\s*:\s*(\d+)/i);
				if (!match) {
					buffer = buffer.subarray(sepIdx + sepLen);
					writeMessage(
						{
							jsonrpc: '2.0',
							id: null,
							error: { code: -32700, message: 'Invalid Content-Length header' },
						},
						'content-length',
					);
					continue;
				}
				const contentLength = Number.parseInt(match[1], 10);
				const bodyStart = sepIdx + sepLen;
				const bodyEnd = bodyStart + contentLength;
				if (buffer.length < bodyEnd) break; // Wait for full body.

				const bodyStr = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
				buffer = buffer.subarray(bodyEnd);

				try {
					const parsed = JSON.parse(bodyStr);
					handleRpcMessage(parsed, 'content-length');
				} catch {
					writeMessage(
						{
							jsonrpc: '2.0',
							id: null,
							error: { code: -32700, message: 'Parse error' },
						},
						'content-length',
					);
				}
			} else {
				const nlIdx = buffer.indexOf(0x0a);
				if (nlIdx === -1) break; // Wait for newline.
				const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
				buffer = buffer.subarray(nlIdx + 1);
				if (!line) continue;

				try {
					const parsed = JSON.parse(line);
					handleRpcMessage(parsed, 'ndjson');
				} catch {
					writeMessage(
						{
							jsonrpc: '2.0',
							id: null,
							error: { code: -32700, message: 'Parse error' },
						},
						'ndjson',
					);
				}
			}
		}
	};

	process.stdin.on('data', (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		drain();
	});

	process.stdin.on('end', () => {
		if (buffer.length > 0) {
			const tail = buffer.toString('utf8').trim();
			if (tail.startsWith('{')) {
				try {
					handleRpcMessage(JSON.parse(tail), 'ndjson');
				} catch {
					// Ignore trailing incomplete fragment on EOF.
				}
			}
		}
	});
}

startStdioServer();
