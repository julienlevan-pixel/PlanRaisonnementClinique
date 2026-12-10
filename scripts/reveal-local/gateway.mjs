// Loopback-only substitute for Kong's WebSocket prefix and tenant Host routing.
import http from "node:http";
import net from "node:net";
import { writeFileSync } from "node:fs";
const server = http.createServer((_, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (req, socket, head) => {
  if (!req.url.startsWith("/realtime/v1/websocket?")) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(Number(process.argv[2]), "127.0.0.1", () => {
    const headers = { ...req.headers, host: "realtime-dev.localhost" };
    upstream.write(
      "GET " +
        req.url.replace("/realtime/v1", "/socket") +
        " HTTP/1.1\r\n" +
        Object.entries(headers)
          .map(([k, v]) => k + ": " + v)
          .join("\r\n") +
        "\r\n\r\n",
    );
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
});
server.listen(0, "127.0.0.1", () =>
  writeFileSync(process.argv[3], String(server.address().port)),
);
