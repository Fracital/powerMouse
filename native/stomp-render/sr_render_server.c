#include "rw_render.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <openssl/evp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

#define WS_GUID "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

static volatile sig_atomic_t g_stop = 0;
static int g_listen_fd = -1;

static void on_sig(int s) {
	(void)s;
	g_stop = 1;
	if (g_listen_fd >= 0) shutdown(g_listen_fd, SHUT_RDWR);
}

static char *read_file(const char *path, size_t *out_len) {
	FILE *fp = fopen(path, "rb");
	if (!fp) return NULL;
	fseek(fp, 0, SEEK_END);
	long sz = ftell(fp);
	fseek(fp, 0, SEEK_SET);
	if (sz < 0) { fclose(fp); return NULL; }
	char *buf = (char *)malloc((size_t)sz + 1);
	if (!buf) { fclose(fp); return NULL; }
	size_t rd = fread(buf, 1, (size_t)sz, fp);
	fclose(fp);
	buf[rd] = '\0';
	if (out_len) *out_len = rd;
	return buf;
}

static int write_all(int fd, const void *buf, size_t n) {
	const uint8_t *p = (const uint8_t *)buf;
	size_t sent = 0;
	while (sent < n) {
		ssize_t w = send(fd, p + sent, n - sent, MSG_NOSIGNAL);
		if (w < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (w == 0) return -1;
		sent += (size_t)w;
	}
	return 0;
}

static ssize_t read_all(int fd, void *buf, size_t n) {
	uint8_t *p = (uint8_t *)buf;
	size_t got = 0;
	while (got < n) {
		ssize_t r = recv(fd, p + got, n - got, 0);
		if (r < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (r == 0) return -1;
		got += (size_t)r;
	}
	return (ssize_t)got;
}

static int ws_send(int fd, uint8_t opcode, const uint8_t *data, size_t len) {
	uint8_t hdr[10];
	size_t hlen = 0;
	hdr[0] = (uint8_t)(0x80 | (opcode & 0x0f));
	if (len < 126) {
		hdr[1] = (uint8_t)len;
		hlen = 2;
	} else if (len <= 0xffff) {
		hdr[1] = 126;
		hdr[2] = (uint8_t)((len >> 8) & 0xff);
		hdr[3] = (uint8_t)(len & 0xff);
		hlen = 4;
	} else {
		hdr[1] = 127;
		for (int i = 0; i < 8; i++) hdr[2 + i] = (uint8_t)((len >> (56 - 8 * i)) & 0xff);
		hlen = 10;
	}
	if (write_all(fd, hdr, hlen) != 0) return -1;
	return (len > 0) ? write_all(fd, data, len) : 0;
}

static void render_send_cb(void *user_data, const uint8_t *data, size_t len) {
	int fd = *(int *)user_data;
	ws_send(fd, 0x02, data, len);
}

static int compute_accept(const char *key, char *out, size_t cap) {
	size_t kl = strlen(key), gl = strlen(WS_GUID);
	char *buf = (char *)malloc(kl + gl + 1);
	if (!buf) return -1;
	memcpy(buf, key, kl);
	memcpy(buf + kl, WS_GUID, gl + 1);
	unsigned char digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	int ok = EVP_Digest(buf, kl + gl, digest, &dlen, EVP_sha1(), NULL);
	free(buf);
	if (!ok || dlen != 20 || cap < 32) return -1;
	int n = EVP_EncodeBlock((unsigned char *)out, digest, (int)dlen);
	if (n < 0 || (size_t)n >= cap) return -1;
	out[n] = '\0';
	return 0;
}

static void extract_hdr(const char *hdrs, const char *name, char *out, size_t cap) {
	out[0] = '\0';
	size_t nl = strlen(name);
	const char *p = hdrs;
	while (p && *p) {
		const char *eol = strstr(p, "\r\n");
		size_t ll = eol ? (size_t)(eol - p) : strlen(p);
		if (ll > nl && strncasecmp(p, name, nl) == 0 && p[nl] == ':') {
			const char *v = p + nl + 1;
			while (v < p + ll && (*v == ' ' || *v == '\t')) v++;
			size_t vl = (size_t)((p + ll) - v);
			if (vl >= cap) vl = cap - 1;
			memcpy(out, v, vl);
			out[vl] = '\0';
			return;
		}
		if (!eol) break;
		p = eol + 2;
	}
}

typedef struct server_cfg {
	int port;
	uint32_t width;
	uint32_t height;
	rw_render_codec codec;
	const char *html;
	size_t html_len;
	const char *css;
	size_t css_len;
} server_cfg;

static void handle_client(int fd, const server_cfg *cfg) {
	int one = 1;
	setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

	char buf[8192];
	size_t used = 0;
	while (used < sizeof(buf) - 1) {
		ssize_t r = recv(fd, buf + used, sizeof(buf) - 1 - used, 0);
		if (r <= 0) { close(fd); return; }
		used += (size_t)r;
		buf[used] = '\0';
		if (strstr(buf, "\r\n\r\n")) break;
	}

	char method[16] = {0}, target[512] = {0};
	if (sscanf(buf, "%15s %511s", method, target) != 2) { close(fd); return; }

	if (strcmp(method, "GET") == 0 && strncmp(target, "/health", 7) == 0) {
		const char *body = "{\"ok\":true,\"server\":\"stomp-render-ws\"}";
		char resp[256];
		snprintf(resp, sizeof(resp),
		         "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
		         "Content-Length: %zu\r\nConnection: close\r\n\r\n%s",
		         strlen(body), body);
		write_all(fd, resp, strlen(resp));
		close(fd);
		return;
	}

	char ws_key[256];
	extract_hdr(buf, "Sec-WebSocket-Key", ws_key, sizeof(ws_key));
	char accept[64];
	if (!*ws_key || compute_accept(ws_key, accept, sizeof(accept)) != 0) {
		const char *resp = "HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
		write_all(fd, resp, strlen(resp));
		close(fd);
		return;
	}

	char resp[512];
	snprintf(resp, sizeof(resp),
	         "HTTP/1.1 101 Switching Protocols\r\n"
	         "Upgrade: websocket\r\n"
	         "Connection: Upgrade\r\n"
	         "Sec-WebSocket-Accept: %s\r\n\r\n",
	         accept);
	if (write_all(fd, resp, strlen(resp)) != 0) { close(fd); return; }

	rw_render_ctx *ctx = rw_render_create(cfg->width, cfg->height, render_send_cb, &fd);
	if (!ctx) { close(fd); return; }
	rw_render_set_codec(ctx, cfg->codec);

	if (cfg->html && cfg->html_len > 0) {
		rw_render_load_html(ctx, cfg->html, cfg->html_len);
		if (cfg->css && cfg->css_len > 0) {
			rw_render_add_stylesheet(ctx, cfg->css, cfg->css_len);
		}
		size_t flen = 0;
		rw_render_flush_frame(ctx, 0.0f, &flen);
		fprintf(stderr, "[sr-ws] initial PAINT_FRAME sent (%zu bytes)\n", flen);
	}

	/* Handle simple text/JSON commands: {"cmd":"scroll","y":240} or {"cmd":"codec","value":"zlib"} */
	for (;;) {
		uint8_t h[2];
		if (read_all(fd, h, 2) < 0) break;
		uint8_t op = h[0] & 0x0f;
		uint8_t masked = (h[1] >> 7) & 1;
		uint64_t plen = h[1] & 0x7f;
		if (plen == 126) {
			uint8_t e[2];
			if (read_all(fd, e, 2) < 0) break;
			plen = ((uint64_t)e[0] << 8) | e[1];
		} else if (plen == 127) {
			uint8_t e[8];
			if (read_all(fd, e, 8) < 0) break;
			plen = 0;
			for (int i = 0; i < 8; i++) plen = (plen << 8) | e[i];
		}
		if (plen > 8 * 1024 * 1024) break;
		uint8_t mask[4] = {0};
		if (masked && read_all(fd, mask, 4) < 0) break;
		uint8_t *payload = NULL;
		if (plen > 0) {
			payload = (uint8_t *)malloc((size_t)plen + 1);
			if (!payload) break;
			if (read_all(fd, payload, (size_t)plen) < 0) { free(payload); break; }
			if (masked) {
				for (uint64_t i = 0; i < plen; i++) payload[i] ^= mask[i & 3];
			}
			payload[plen] = '\0';
		}

		if (op == 0x08) {
			uint8_t cb[2] = {0x03, 0xe8};
			ws_send(fd, 0x08, cb, 2);
			free(payload);
			break;
		} else if (op == 0x09) {
			ws_send(fd, 0x0a, payload, (size_t)plen);
		} else if (payload && (op == 0x01 || op == 0x02)) {
			const char *s = (const char *)payload;
			if (strstr(s, "\"scroll\"")) {
				const char *yp = strstr(s, "\"y\":");
				float sy = yp ? strtof(yp + 4, NULL) : 0.0f;
				size_t flen = 0;
				rw_render_flush_frame(ctx, sy, &flen);
				fprintf(stderr, "[sr-ws] scroll y=%.1f PAINT_FRAME (%zu bytes)\n", sy, flen);
			} else if (strstr(s, "\"mutate\"")) {
				/* Demonstrate live mutation path through rw_render_* */
				uint32_t bid = 90001, tid = 90002;
				rw_render_create_element(ctx, bid, "div");
				rw_render_set_attr(ctx, bid, "style",
				                   "position:absolute;top:12px;right:12px;padding:6px 12px;"
				                   "background:#0b57d0;color:#ffffff;border-radius:4px;font-size:13px;");
				const char *badge = "LIVE MUTATION OK";
				rw_render_create_text(ctx, tid, badge, strlen(badge));
				rw_render_append_child(ctx, bid, tid);
				rw_render_append_child(ctx, rw_render_body_id(ctx), bid);
				size_t flen = 0;
				rw_render_flush_frame(ctx, 0.0f, &flen);
				fprintf(stderr, "[sr-ws] mutate PAINT_FRAME (%zu bytes)\n", flen);
			} else if (strstr(s, "\"zlib\"")) {
				rw_render_set_codec(ctx, RW_RENDER_CODEC_ZLIB);
				size_t flen = 0;
				rw_render_flush_frame(ctx, 0.0f, &flen);
			} else if (strstr(s, "\"png\"")) {
				rw_render_set_codec(ctx, RW_RENDER_CODEC_PNG);
				size_t flen = 0;
				rw_render_flush_frame(ctx, 0.0f, &flen);
			}
		}
		free(payload);
	}

	rw_render_destroy(ctx);
	close(fd);
}

int main(int argc, char **argv) {
	signal(SIGPIPE, SIG_IGN);
	signal(SIGINT, on_sig);
	signal(SIGTERM, on_sig);

	server_cfg cfg = {
		.port = 18141,
		.width = 1024,
		.height = 768,
		.codec = RW_RENDER_CODEC_PNG,
	};
	const char *html_path = NULL;
	const char *css_path = NULL;

	for (int i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) cfg.port = atoi(argv[++i]);
		else if (strcmp(argv[i], "--html") == 0 && i + 1 < argc) html_path = argv[++i];
		else if (strcmp(argv[i], "--css") == 0 && i + 1 < argc) css_path = argv[++i];
		else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) cfg.width = (uint32_t)atoi(argv[++i]);
		else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) cfg.height = (uint32_t)atoi(argv[++i]);
		else if (strcmp(argv[i], "--codec") == 0 && i + 1 < argc) {
			const char *c = argv[++i];
			if (strcmp(c, "zlib") == 0) cfg.codec = RW_RENDER_CODEC_ZLIB;
			else if (strcmp(c, "raw") == 0) cfg.codec = RW_RENDER_CODEC_RAW;
			else cfg.codec = RW_RENDER_CODEC_PNG;
		}
	}

	char *html_buf = NULL;
	char *css_buf = NULL;
	if (html_path) {
		html_buf = read_file(html_path, &cfg.html_len);
		cfg.html = html_buf;
	}
	if (css_path) {
		css_buf = read_file(css_path, &cfg.css_len);
		cfg.css = css_buf;
	}

	int lfd = socket(AF_INET, SOCK_STREAM, 0);
	if (lfd < 0) { perror("socket"); return 1; }
	int opt = 1;
	setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	addr.sin_port = htons((uint16_t)cfg.port);

	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
		perror("bind");
		close(lfd);
		return 1;
	}
	if (listen(lfd, 16) < 0) { perror("listen"); close(lfd); return 1; }
	g_listen_fd = lfd;
	fprintf(stderr, "[sr-ws] listening on ws://127.0.0.1:%d/_rw (width=%u height=%u codec=%d)\n",
	        cfg.port, cfg.width, cfg.height, (int)cfg.codec);
	fflush(stderr);

	while (!g_stop) {
		int cfd = accept(lfd, NULL, NULL);
		if (cfd < 0) {
			if (errno == EINTR) continue;
			if (g_stop) break;
			continue;
		}
		handle_client(cfd, &cfg);
	}

	close(lfd);
	free(html_buf);
	free(css_buf);
	return 0;
}
