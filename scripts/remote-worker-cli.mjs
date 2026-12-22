import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { attachRemoteWorkerServer } from '../dist/remote-worker-server.mjs';

process.on('uncaughtException', (err) => {
	console.error('[remote-worker] uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
	console.error('[remote-worker] unhandledRejection:', err);
});

const port = Number(
	process.env.PORT || process.env.STOMP_REMOTE_WORKER_PORT || 8091,
);
const host = process.env.HOST || '127.0.0.1';

const server = createServer((req, res) => {
	const url = req.url || '/';
	if (url === '/health' || url === '/_rw/health') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ok: true, sessions: store.size }));
		return;
	}
	res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
	res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });
const store = attachRemoteWorkerServer(wss);

server.on('upgrade', (req, socket, head) => {
	const url = req.url || '';
	if (url.startsWith('/_rw')) {
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit('connection', ws, req);
		});
		return;
	}
	socket.destroy();
});

server.listen(port, host, () => {
	const addr = server.address();
	const actualPort = typeof addr === 'object' && addr ? addr.port : port;
	console.log(
		`stomp remote worker listening on http://${host}:${actualPort}/_rw`,
	);
});
