'use strict';
// Shared by model clients and Clodex. Only the sidecar knows the upstream password.
// Local clients use HTTP CONNECT; TLS to the destination stays inside that tunnel.
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const path = require('path');
const { X509Certificate } = require('crypto');
const TIMEOUT = 12000;

async function connect(profile, host, port) {
  if (profile.type === 'socks5') {
    const { SocksClient } = require(path.join(process.env.WEB_CHAT_MODULES || '/opt/claude-web-chat/node_modules', 'socks'));
    const { socket } = await SocksClient.createConnection({
      command: 'connect', timeout: TIMEOUT, destination: { host, port },
      proxy: { host: profile.host, port: profile.port, type: 5, userId: profile.username, password: profile.password },
    });
    return socket;
  }
  const secure = profile.type === 'https';
  const target = (net.isIPv6(host) ? `[${host}]` : host) + ':' + port;
  const headers = { Host: target };
  if (profile.username) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${profile.username}:${profile.password || ''}`).toString('base64');
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      host: profile.host, port: profile.port, method: 'CONNECT', path: target, headers, agent: false,
      // Host is the CONNECT destination, not the proxy's TLS identity.
      ...(secure ? { servername: net.isIP(profile.host) ? '' : profile.host, rejectUnauthorized: true,
        ...(profile.certificate ? { ca: profile.certificate } : {}),
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(profile.host, cert) } : {}),
    });
    const timer = setTimeout(() => req.destroy(new Error('Proxy timeout')), TIMEOUT);
    req.once('error', e => { clearTimeout(timer); reject(e); });
    req.once('connect', (response, socket, head) => {
      clearTimeout(timer);
      if (response.statusCode !== 200) {
        socket.destroy(); reject(new Error(`Proxy returned HTTP ${response.statusCode}`)); return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

function create(profile) {
  const server = http.createServer((req, res) => { res.writeHead(405); res.end('HTTPS CONNECT only'); });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    const m = /^(?:\[([a-f\d:]+)\]|([a-z\d.-]+)):(\d{1,5})$/i.exec(req.url);
    if (!m || !Number(m[3]) || Number(m[3]) > 65535) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    let peer;
    try { peer = await connect(profile, m[1] || m[2], Number(m[3])); }
    catch (_) { client.end('HTTP/1.1 502 Proxy connection failed\r\n\r\n'); return; }
    if (client.destroyed) { peer.destroy(); return; }
    peer.on('error', () => peer.destroy());
    client.once('close', () => peer.destroy());
    peer.once('close', () => client.destroy());
    client.write('HTTP/1.1 200 Connection established\r\n\r\n');
    if (head.length) peer.write(head);
    client.pipe(peer); peer.pipe(client);
  });
  return server;
}

// Explicit Settings action only. The fixed HTTPS destination never sees proxy credentials.
async function check(profile) {
  const host = 'api.ipify.org', started = Date.now();
  const socket = await connect(profile, host, 443);
  return new Promise((resolve, reject) => {
    const peer = tls.connect({ socket, servername: host, rejectUnauthorized: true });
    let response = '';
    const timer = setTimeout(() => peer.destroy(new Error('Proxy timeout')), TIMEOUT);
    peer.once('secureConnect', () => peer.write(`GET / HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    peer.on('data', d => { response += d; if (response.length > 16384) peer.destroy(new Error('Invalid response')); });
    peer.on('error', reject);
    peer.once('close', () => {
      clearTimeout(timer);
      const ip = (response.split('\r\n\r\n')[1] || '').trim();
      if (!/^HTTP\/1\.\d 200 /.test(response) || !net.isIP(ip)) return reject(new Error('Invalid response'));
      resolve({ ip, ms: Date.now() - started });
    });
  });
}
// A proxy's certificate is public data: read it from the TLS handshake without verifying,
// so Settings can pin it with one click instead of a manual PEM upload.
function cert(profile) {
  return new Promise((resolve, reject) => {
    const peer = tls.connect({
      host: profile.host, port: profile.port, rejectUnauthorized: false,
      servername: net.isIP(profile.host) ? '' : profile.host,
    }, () => {
      const timer2 = setTimeout(() => peer.destroy(), TIMEOUT);
      try { resolve({ pem: new X509Certificate(peer.getPeerCertificate().raw).toString(), fingerprint: peer.getPeerCertificate().fingerprint256 }); }
      catch (e) { reject(e); }
      finally { clearTimeout(timer2); peer.destroy(); }
    });
    const timer = setTimeout(() => peer.destroy(new Error('Proxy timeout')), TIMEOUT);
    peer.once('error', e => { clearTimeout(timer); reject(e); });
    peer.once('close', () => clearTimeout(timer));
  });
}
module.exports = { create, connect, check, cert };
