// Lightweight HTTP server for Windows and Armbian (Node.js 18+)
// It adapts Node.js requests to the existing Cloudflare Worker handler.

import http from 'node:http';
import os from 'node:os';
import { handleRequest } from './src/index.js';

// In-memory KV shim compatible with SUBLINK_KV used in Worker code
class MemoryKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    const rec = this.store.get(key);
    if (!rec) return null;
    if (rec.exp && rec.exp <= Math.floor(Date.now() / 1000)) {
      this.store.delete(key);
      return null;
    }
    return rec.value;
  }
  async put(key, value, options = {}) {
    let exp = null;
    if (options.expirationTtl && Number.isFinite(options.expirationTtl)) {
      exp = Math.floor(Date.now() / 1000) + Number(options.expirationTtl);
    }
    this.store.set(key, { value, exp });
  }
}

// Expose global SUBLINK_KV for compatibility
if (!globalThis.SUBLINK_KV) {
  globalThis.SUBLINK_KV = new MemoryKV();
}

const PORT = process.env.PORT || 8787;

// Detect the first non-internal IPv4 address on LAN
function getLocalAddress() {
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net && net.family === 'IPv4' && !net.internal) {
          return net.address;
        }
      }
    }
  } catch {}
  return null;
}

const LAN_IP = getLocalAddress();

const server = http.createServer(async (req, res) => {
  try {
    let host = req.headers.host || `localhost:${PORT}`;
    const [rawHost, rawPort] = host.split(':');
    const isLocal = rawHost === 'localhost' || rawHost === '127.0.0.1' || rawHost === '::1';
    const effectiveHost = isLocal && LAN_IP ? `${LAN_IP}:${rawPort || PORT}` : host;
    const fullUrl = `http://${effectiveHost}${req.url}`;

    // Build Headers from Node request
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }

    // Build Request compatible with Worker handler
    const init = { method: req.method, headers };
    if (!['GET', 'HEAD'].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      init.body = Buffer.concat(chunks);
    }
    const request = new Request(fullUrl, init);

    const response = await handleRequest(request);

    // Write status and headers
    res.statusCode = response.status;
    for (const [k, v] of response.headers) {
      try { res.setHeader(k, v); } catch {}
    }

    // Stream body to Node response
    if (response.body) {
      const reader = response.body.getReader();
      const pump = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        res.end();
      };
      pump().catch(() => {
        try { res.writeHead(500); } catch {}
        res.end('Internal Server Error');
      });
    } else {
      res.end();
    }
  } catch (err) {
    console.error(err);
    try { res.writeHead(500); } catch {}
    res.end('Internal Server Error');
  }
});

server.listen(PORT, () => {
  const lanUrl = LAN_IP ? `http://${LAN_IP}:${PORT}/` : null;
  console.log(`Sublink local server is running at http://localhost:${PORT}/`);
  if (lanUrl) {
    console.log(`Sublink local server (LAN) is also available at ${lanUrl}`);
  }
});