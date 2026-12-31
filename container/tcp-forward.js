// 极简 TCP 转发：把 0.0.0.0:<listen> 转发到 127.0.0.1:<target>
// 用途：Firefox 的 BiDi/RDP 端口只监听容器内 loopback，宿主机映射不通
const net = require('net');

function forward(listenPort, targetPort, label) {
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    client.pipe(upstream).pipe(client);
    const kill = () => { client.destroy(); upstream.destroy(); };
    client.on('error', kill);
    upstream.on('error', kill);
  });
  server.on('error', (e) => console.error(`[proxy:${label}] ${e.message}`));
  server.listen(listenPort, '0.0.0.0', () => {
    console.log(`[proxy:${label}] 0.0.0.0:${listenPort} -> 127.0.0.1:${targetPort}`);
  });
}

forward(Number(process.env.BIDI_PROXY_PORT || 19222), Number(process.env.BIDI_PORT || 9222), 'bidi');
forward(Number(process.env.RDP_PROXY_PORT || 16000), Number(process.env.RDP_PORT || 6000), 'rdp');
