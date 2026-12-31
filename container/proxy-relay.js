#!/usr/bin/env node
// Zero-dependency local proxy auth relay for Firefox/Camoufox inside Docker.
// Listens on 127.0.0.1:<PROXY_RELAY_PORT> (default 18118) with no auth and forwards to an
// authenticated upstream HTTP(S) proxy or SOCKS5 proxy (RFC 1929 username/password, remote DNS preserved).

const net = require("node:net");
const http = require("node:http");

const upstreamRaw = process.env.UPSTREAM_PROXY_URL || "";
const listenPort = Number(process.env.PROXY_RELAY_PORT || 18118);

if (!upstreamRaw) {
  console.error("[proxy-relay] UPSTREAM_PROXY_URL is empty, exiting.");
  process.exit(1);
}

const u = new URL(upstreamRaw);
const proto = u.protocol.replace(":", "").toLowerCase();
const upHost = u.hostname;
const upPort = Number(u.port) || (proto === "https" ? 443 : proto.startsWith("socks") ? 1080 : 80);
const user = decodeURIComponent(u.username || "");
const pass = decodeURIComponent(u.password || "");

function startHttpRelay() {
  const authHeader = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

  const server = http.createServer((clientReq, clientRes) => {
    const headers = { ...clientReq.headers, "proxy-authorization": authHeader };
    const upReq = http.request(
      {
        host: upHost,
        port: upPort,
        method: clientReq.method,
        path: clientReq.url,
        headers,
      },
      (upRes) => {
        clientRes.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(clientRes);
      }
    );
    upReq.on("error", (err) => {
      if (!clientRes.headersSent) clientRes.writeHead(502);
      clientRes.end(`Upstream proxy error: ${err.message}`);
    });
    clientReq.pipe(upReq);
  });

  server.on("connect", (req, clientSocket, head) => {
    const upstream = net.connect(upPort, upHost, () => {
      const connectLines = [
        `CONNECT ${req.url} HTTP/1.1`,
        `Host: ${req.url}`,
        `Proxy-Authorization: ${authHeader}`,
        `Proxy-Connection: Keep-Alive`,
        "",
        "",
      ];
      upstream.write(connectLines.join("\r\n"));
    });

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      upstream.removeListener("data", onData);
      const statusLine = headerBuf.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      const rest = headerBuf.subarray(idx + 4);
      if (/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length > 0) clientSocket.write(rest);
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } else {
        clientSocket.write(`${statusLine || "HTTP/1.1 502 Bad Gateway"}\r\n\r\n`);
        clientSocket.destroy();
        upstream.destroy();
      }
    };
    upstream.on("data", onData);

    const teardown = () => {
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", teardown);
    clientSocket.on("error", teardown);
  });

  server.listen(listenPort, "127.0.0.1", () => {
    console.log(`[proxy-relay] HTTP auth relay listening on 127.0.0.1:${listenPort} -> ${proto}://${upHost}:${upPort}`);
  });
}

function readExact(socket, n) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let total = 0;
    const onData = (buf) => {
      chunks.push(buf);
      total += buf.length;
      if (total >= n) {
        cleanup();
        const combined = Buffer.concat(chunks);
        const wanted = combined.subarray(0, n);
        const extra = combined.subarray(n);
        if (extra.length > 0) socket.unshift(extra);
        resolve(wanted);
      }
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("Unexpected EOF during SOCKS5 handshake"));
    };
    const cleanup = () => {
      socket.removeListener("data", onData);
      socket.removeListener("error", onErr);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
  });
}

function startSocks5Relay() {
  const server = net.createServer(async (client) => {
    let upstream = null;
    try {
      // 1. Local SOCKS5 greeting from Firefox (no-auth)
      const verN = await readExact(client, 2);
      if (verN[0] !== 0x05) throw new Error("Not SOCKS5");
      await readExact(client, verN[1]);
      client.write(Buffer.from([0x05, 0x00]));

      // 2. Read Firefox SOCKS5 request header (VER, CMD, RSV, ATYP) + addr + port
      const reqHead = await readExact(client, 4);
      const atyp = reqHead[3];
      let addrBuf;
      if (atyp === 0x01) {
        addrBuf = await readExact(client, 4);
      } else if (atyp === 0x03) {
        const lenBuf = await readExact(client, 1);
        const domBuf = await readExact(client, lenBuf[0]);
        addrBuf = Buffer.concat([lenBuf, domBuf]);
      } else if (atyp === 0x04) {
        addrBuf = await readExact(client, 16);
      } else {
        throw new Error(`Unsupported ATYP ${atyp}`);
      }
      const portBuf = await readExact(client, 2);
      const fullReq = Buffer.concat([reqHead, addrBuf, portBuf]);

      // 3. Connect to upstream SOCKS5 and perform RFC 1929 auth
      upstream = net.connect(upPort, upHost);
      await new Promise((resolve, reject) => {
        upstream.once("connect", resolve);
        upstream.once("error", reject);
      });

      upstream.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
      const upChoice = await readExact(upstream, 2);
      if (upChoice[0] !== 0x05) throw new Error("Invalid upstream SOCKS5 response");
      if (upChoice[1] === 0x02) {
        const uBuf = Buffer.from(user, "utf8");
        const pBuf = Buffer.from(pass, "utf8");
        upstream.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
        const authRes = await readExact(upstream, 2);
        if (authRes[1] !== 0x00) throw new Error("Upstream SOCKS5 authentication failed");
      } else if (upChoice[1] !== 0x00) {
        throw new Error(`Upstream rejected SOCKS5 auth methods: ${upChoice[1]}`);
      }

      // 4. Forward original SOCKS5 CONNECT request verbatim (preserves remote DNS ATYP=0x03)
      upstream.write(fullReq);
      const repHead = await readExact(upstream, 4);
      let repAddr;
      if (repHead[3] === 0x01) {
        repAddr = await readExact(upstream, 4);
      } else if (repHead[3] === 0x03) {
        const lenBuf = await readExact(upstream, 1);
        const domBuf = await readExact(upstream, lenBuf[0]);
        repAddr = Buffer.concat([lenBuf, domBuf]);
      } else if (repHead[3] === 0x04) {
        repAddr = await readExact(upstream, 16);
      } else {
        throw new Error(`Unsupported upstream reply ATYP ${repHead[3]}`);
      }
      const repPort = await readExact(upstream, 2);
      client.write(Buffer.concat([repHead, repAddr, repPort]));

      if (repHead[1] !== 0x00) {
        client.destroy();
        upstream.destroy();
        return;
      }

      client.pipe(upstream);
      upstream.pipe(client);
      const kill = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on("error", kill);
      upstream.on("error", kill);
    } catch (err) {
      client.destroy();
      if (upstream) upstream.destroy();
    }
  });

  server.listen(listenPort, "127.0.0.1", () => {
    console.log(`[proxy-relay] SOCKS5 auth relay listening on 127.0.0.1:${listenPort} -> ${proto}://${upHost}:${upPort}`);
  });
}

if (proto === "http" || proto === "https") {
  startHttpRelay();
} else if (proto === "socks5" || proto === "socks5h" || proto === "socks") {
  startSocks5Relay();
} else {
  console.error(`[proxy-relay] Unsupported protocol: ${proto}`);
  process.exit(1);
}
