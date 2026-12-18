import { validateFiles, maxBytes, maxText } from './transport.mjs';

const encoder = new TextEncoder(), decoder = new TextDecoder();
const LEGACY_CHUNK = 32 * 1024;
const P2P_CHUNK = 64 * 1024;
const RELAY_CHUNK = 256 * 1024;
const MAX_FRAME_WIRE = 540 * 1024;
const MAX_TEXT_V2 = 64 * 1024;
const COALESCE_BYTES = 4 * 1024 * 1024;
const PING_INTERVAL_MS = 20000;
const HEARTBEAT_TIMEOUT_MS = 45000;

function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4096) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 4096, bytes.length)));
  }
  return btoa(out);
}
const to64 = bytes => bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const from64 = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const randomId = () => crypto.randomUUID();
const opposite = role => role === 'host' ? 'guest' : 'host';
const home = () => new URL('./phone', location.href);
function checkSecret(secret) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('This is not a ClipBridge phone invitation.');
  return from64(secret);
}

export async function packInvitation(kind, data) {
  const stream = new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('deflate'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length > 12000) throw new Error('Pairing information is too large. Turn off extra VPN/network adapters and try again.');
  const url = home();
  url.hash = `${kind}=${to64(bytes)}`;
  return url.href;
}

export async function readInvitation(value) {
  const url = new URL(value.trim());
  if (url.origin !== home().origin || ![home().pathname, home().pathname + '.html'].includes(url.pathname) || url.search || url.username || url.password) throw new Error('Use a ClipBridge phone-to-phone invitation.');
  const fields = new URLSearchParams(url.hash.slice(1));
  if (fields.has('mobile')) {
    checkSecret(fields.get('mobile'));
    return { kind: 'mobile', secret: fields.get('mobile') };
  }
  const kind = fields.has('offer') ? 'offer' : fields.has('answer') ? 'answer' : '';
  const value64 = fields.get(kind);
  if (!kind || !value64 || value64.length > 16000 || !/^[A-Za-z0-9_-]+$/.test(value64)) throw new Error('Use a ClipBridge phone invitation or return QR.');
  // Bound decompression even for a hostile QR/photo.
  const reader = new Blob([from64(value64)]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let size = 0; const parts = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32768) throw new Error('Pairing information is too large.');
      parts.push(value);
    }
  } finally { await reader.cancel(); }
  const data = JSON.parse(await new Blob(parts).text());
  if (data.v !== 1 || typeof data.sdp !== 'string' || data.sdp.length > 30000) throw new Error('Invalid offline pairing information.');
  if (kind === 'offer') checkSecret(data.secret);
  else if (!/^[a-f0-9]{64}$/.test(data.room)) throw new Error('Invalid return QR.');
  return { kind, ...data };
}

async function gather(peer, timeoutMs = 12000, allowPartial = false) {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      if (allowPartial) resolve();
      else reject(new Error('Could not prepare the local connection. Check Wi-Fi and try again.'));
    }, timeoutMs);
    const changed = () => { if (peer.iceGatheringState === 'complete') { cleanup(); resolve(); } };
    const cleanup = () => { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', changed); };
    peer.addEventListener('icegatheringstatechange', changed);
  });
}

function waitBufferedLow(transport, isSocket, maxBuffered, signal) {
  if (transport.bufferedAmount <= maxBuffered) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      clearInterval(poll);
      if (!isSocket) transport.removeEventListener('bufferedamountlow', onLow);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onLow = () => { if (transport.bufferedAmount <= maxBuffered) finish(); };
    const onAbort = () => finish(signal.reason || new Error('Transfer cancelled.'));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!isSocket) transport.addEventListener('bufferedamountlow', onLow);
    const poll = setInterval(() => {
      if (transport.readyState !== (isSocket ? WebSocket.OPEN : 'open')) {
        finish(new Error('The other phone is disconnected.'));
      } else if (transport.bufferedAmount <= maxBuffered) {
        finish();
      }
    }, 12);
  });
}

function flushCoalesced(task) {
  if (!task.bufParts.length) return;
  task.parts.push(new Blob(task.bufParts));
  task.bufParts = [];
  task.bufBytes = 0;
}

export class PhoneSession extends EventTarget {
  constructor() {
    super();
    this.sequence = 0;
    this.lastSequence = 0;
    this.p2pSequence = 0;
    this.p2pLastSequence = 0;
    this.pending = new Map();
    this.receiveChain = Promise.resolve();
    this.p2pReceiveChain = Promise.resolve();
    this.sendChain = Promise.resolve();
    this.p2pSendChain = Promise.resolve();
    this.closed = false;
    this.peerCaps = { v: 1, maxChunk: LEGACY_CHUNK, batchAck: false, p2p: false };
    this.p2pReady = false;
    this.cancelledIds = new Set();
    this.lastActivity = performance.now();
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get maxTextBytes() {
    return this.peerCaps.v >= 2 ? MAX_TEXT_V2 : maxText;
  }

  get transportMode() {
    if (this.channel) return 'offline';
    if (this.p2pReady && this.p2pChannel?.readyState === 'open') return 'p2p';
    return 'relay';
  }

  async prepare(role, secret = to64(crypto.getRandomValues(new Uint8Array(32)))) {
    this.role = role;
    this.secret = secret;
    const material = checkSecret(secret);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...encoder.encode('ClipBridge phone v1\0'), ...material])));
    this.room = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    this.code = String(new DataView(digest.buffer).getUint32(0) % 1000000).padStart(6, '0');
    this.key = await crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return this;
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.lastActivity = performance.now();
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
      if (performance.now() - this.lastActivity > HEARTBEAT_TIMEOUT_MS) {
        this.close('Connection timed out. Keep both phones open and reconnect.');
        return;
      }
      try { this.socket.send('ping'); } catch { this.close('Connection lost. Pair again.'); }
    }, PING_INTERVAL_MS);
  }

  stopHeartbeat() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  async online(role, secret) {
    await this.prepare(role, secret);
    const url = new URL(`mobile/${this.room}/${role}`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.socket = new WebSocket(url);
    this.socket.binaryType = 'arraybuffer';
    this.socket.addEventListener('message', event => {
      this.lastActivity = performance.now();
      if (event.data === 'pong') return;
      if (typeof event.data === 'string') {
        try { if (JSON.parse(event.data).event === 'ready') this.hello(); } catch { this.close('Invalid relay response.'); }
      } else this.queue(event.data, false);
    });
    this.socket.addEventListener('close', () => this.close('The other phone disconnected, the invitation expired, or the service limit was reached. Create or scan a new invitation.'));
    this.socket.addEventListener('error', () => this.close('Could not reach the online sharing service. Check internet access or use Offline nearby.'));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('Online sharing did not connect. Check your internet connection.')); }, 15000);
      const open = () => { cleanup(); resolve(); };
      const error = () => { cleanup(); reject(new Error('Invitation is unavailable. Ask the other phone to create a new one.')); };
      const cleanup = () => { clearTimeout(timer); this.socket.removeEventListener('open', open); this.socket.removeEventListener('error', error); };
      this.socket.addEventListener('open', open);
      this.socket.addEventListener('error', error);
    });
    this.startHeartbeat();
    const invitation = home(); invitation.hash = 'mobile=' + this.secret;
    return invitation.href;
  }

  attach(channel) {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 256 * 1024;
    channel.addEventListener('message', event => this.queue(event.data, false));
    channel.addEventListener('open', () => this.hello());
    channel.addEventListener('close', () => this.close('The local connection ended. Keep both phones open and pair again.'));
    channel.addEventListener('error', () => this.close('The local connection failed. Check Wi-Fi or use Online.'));
  }

  async offline(offer) {
    if (!window.RTCPeerConnection) throw new Error('Local sharing needs WebRTC. Update your browser or use Online.');
    await this.prepare(offer ? 'guest' : 'host', offer?.secret);
    this.peer = new RTCPeerConnection({ iceServers: [] });
    this.peer.addEventListener('connectionstatechange', () => {
      if (this.peer.connectionState === 'failed') this.close('Could not connect locally. Use the same Wi-Fi/hotspot, or try Online.');
    });
    if (offer) {
      this.peer.addEventListener('datachannel', event => {
        if (event.channel.label === 'clipbridge-phone-v1' && !this.channel) this.attach(event.channel);
        else event.channel.close();
      });
      await this.peer.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      await this.peer.setLocalDescription(await this.peer.createAnswer());
    } else {
      this.attach(this.peer.createDataChannel('clipbridge-phone-v1'));
      await this.peer.setLocalDescription(await this.peer.createOffer());
    }
    await gather(this.peer);
    return packInvitation(offer ? 'answer' : 'offer', { v: 1, ...(offer ? { room: this.room } : { secret: this.secret }), sdp: this.peer.localDescription.sdp });
  }

  async answer(invitation) {
    if (!this.peer || this.role !== 'host' || invitation.room !== this.room) throw new Error('This return QR belongs to a different invitation.');
    await this.peer.setRemoteDescription({ type: 'answer', sdp: invitation.sdp });
  }

  // Opportunistic direct LAN WebRTC upgrade when Online mode runs on the same Wi-Fi.
  // Failures silently fall back to the fast 256 KB WebSocket relay.
  attachP2P(channel) {
    this.p2pChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 256 * 1024;
    channel.addEventListener('message', event => this.queue(event.data, true));
    channel.addEventListener('open', () => {
      if (this.closed) return;
      this.frame({ type: 'p2p-hello', role: this.role }, undefined, { useP2P: true }).catch(() => this.teardownP2P());
    });
    channel.addEventListener('close', () => this.teardownP2P());
    channel.addEventListener('error', () => this.teardownP2P());
  }

  teardownP2P() {
    const wasReady = this.p2pReady;
    this.p2pReady = false;
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.useP2P) {
        this.pending.delete(id);
        entry.reject(new Error('Direct Wi-Fi link ended. Try again over online relay.'));
      }
    }
    try { this.p2pChannel?.close(); } catch {}
    try { this.p2pPeer?.close(); } catch {}
    this.p2pChannel = null;
    this.p2pPeer = null;
    if (wasReady && !this.closed) this.emit('transport', { mode: this.transportMode });
  }

  async startP2PUpgrade() {
    if (this.closed || !this.socket || !window.RTCPeerConnection || this.p2pPeer) return;
    try {
      const peer = new RTCPeerConnection({ iceServers: [] });
      this.p2pPeer = peer;
      peer.addEventListener('connectionstatechange', () => {
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') this.teardownP2P();
      });
      this.attachP2P(peer.createDataChannel('clipbridge-phone-p2p-v2'));
      await peer.setLocalDescription(await peer.createOffer());
      await gather(peer, 2500, true);
      if (this.closed || this.p2pPeer !== peer || !peer.localDescription?.sdp) return;
      await this.frame({ type: 'p2p-offer', sdp: peer.localDescription.sdp });
    } catch { this.teardownP2P(); }
  }

  async handleP2POffer(sdp) {
    if (this.closed || !this.socket || !window.RTCPeerConnection || this.p2pPeer || typeof sdp !== 'string' || sdp.length > 30000) return;
    try {
      const peer = new RTCPeerConnection({ iceServers: [] });
      this.p2pPeer = peer;
      peer.addEventListener('connectionstatechange', () => {
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') this.teardownP2P();
      });
      peer.addEventListener('datachannel', event => {
        if (event.channel.label === 'clipbridge-phone-p2p-v2' && !this.p2pChannel) this.attachP2P(event.channel);
        else event.channel.close();
      });
      await peer.setRemoteDescription({ type: 'offer', sdp });
      await peer.setLocalDescription(await peer.createAnswer());
      await gather(peer, 2500, true);
      if (this.closed || this.p2pPeer !== peer || !peer.localDescription?.sdp) return;
      await this.frame({ type: 'p2p-answer', sdp: peer.localDescription.sdp });
    } catch { this.teardownP2P(); }
  }

  async handleP2PAnswer(sdp) {
    if (this.closed || !this.p2pPeer || this.role !== 'host' || typeof sdp !== 'string' || sdp.length > 30000) return;
    try { await this.p2pPeer.setRemoteDescription({ type: 'answer', sdp }); }
    catch { this.teardownP2P(); }
  }

  hello() {
    if (this.helloSent || this.closed) return;
    this.helloSent = true;
    const maxChunk = this.channel ? P2P_CHUNK : RELAY_CHUNK;
    this.frame({ type: 'hello', role: this.role, v: 2, maxChunk, batchAck: true, p2p: Boolean(window.RTCPeerConnection) })
      .catch(error => this.close(error.message));
  }

  frame(meta, bytes = new Uint8Array(), options = {}) {
    const useP2P = Boolean(options.useP2P);
    const signal = options.signal;
    const transferId = options.transferId;
    const chainKey = useP2P ? 'p2pSendChain' : 'sendChain';
    const action = this[chainKey].then(async () => {
      if (this.closed) throw new Error('The other phone is disconnected.');
      if (signal?.aborted) throw (signal.reason || new Error('Transfer cancelled.'));
      if (transferId && this.cancelledIds.has(transferId)) throw new Error('Transfer cancelled.');
      const json = encoder.encode(JSON.stringify(meta));
      const maxPayload = useP2P ? P2P_CHUNK : (this.channel ? P2P_CHUNK : RELAY_CHUNK);
      if (json.length > 131072 || bytes.length > maxPayload) throw new Error('Transfer frame is too large.');
      const clear = new Uint8Array(4 + json.length + bytes.length);
      new DataView(clear.buffer).setUint32(0, json.length);
      clear.set(json, 4); clear.set(bytes, 4 + json.length);
      const transport = useP2P ? this.p2pChannel : (this.socket || this.channel);
      const isSocket = !useP2P && Boolean(this.socket);
      if (transport?.readyState !== (isSocket ? WebSocket.OPEN : 'open')) {
        throw new Error(useP2P ? 'Direct Wi-Fi link ended.' : 'The other phone is disconnected.');
      }
      const maxBuffered = isSocket ? 4 * 1024 * 1024 : 1024 * 1024;
      if (transport.bufferedAmount > maxBuffered) {
        await waitBufferedLow(transport, isSocket, maxBuffered, signal);
        if (this.closed) throw new Error('The other phone is disconnected.');
        if (transferId && this.cancelledIds.has(transferId)) throw new Error('Transfer cancelled.');
      }
      const seq = useP2P ? ++this.p2pSequence : ++this.sequence;
      const aadPrefix = useP2P ? 'CB-phone1-p2p' : 'CB-phone1';
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce,
        additionalData: encoder.encode(`${aadPrefix} ${this.room} ${this.role} ${seq}`) }, this.key, clear));
      const wire = new Uint8Array(16 + cipher.length);
      new DataView(wire.buffer).setUint32(0, seq); wire.set(nonce, 4); wire.set(cipher, 16);
      if (transport?.readyState !== (isSocket ? WebSocket.OPEN : 'open')) {
        throw new Error(useP2P ? 'Direct Wi-Fi link ended.' : 'The other phone is disconnected.');
      }
      transport.send(wire);
    });
    this[chainKey] = action.catch(() => {});
    return action;
  }

  queue(wire, fromP2P = false) {
    if (fromP2P) {
      this.p2pReceiveChain = this.p2pReceiveChain
        .then(() => this.read(wire, true))
        .catch(() => this.teardownP2P());
    } else {
      this.receiveChain = this.receiveChain
        .then(() => this.read(wire, false))
        .catch(error => this.close(error.message || 'The transfer could not be verified. Pair again.'));
    }
  }

  async read(wire, fromP2P = false) {
    if (!(wire instanceof ArrayBuffer) || wire.byteLength < 36 || wire.byteLength > MAX_FRAME_WIRE) throw new Error('Invalid transfer frame.');
    const seq = new DataView(wire).getUint32(0);
    const expectedSeq = (fromP2P ? this.p2pLastSequence : this.lastSequence) + 1;
    if (seq !== expectedSeq) throw new Error('Transfer sequence could not be verified.');
    const aadPrefix = fromP2P ? 'CB-phone1-p2p' : 'CB-phone1';
    const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(wire, 4, 12),
      additionalData: encoder.encode(`${aadPrefix} ${this.room} ${opposite(this.role)} ${seq}`) }, this.key, new Uint8Array(wire, 16));
    const length = new DataView(raw).getUint32(0);
    if (length > 131072 || length > raw.byteLength - 4) throw new Error('Invalid transfer metadata.');
    const meta = JSON.parse(decoder.decode(new Uint8Array(raw, 4, length)));
    const bytes = new Uint8Array(raw, 4 + length);
    if (fromP2P) this.p2pLastSequence = seq; else this.lastSequence = seq;

    if (fromP2P) {
      if (meta.type === 'p2p-hello') {
        if (meta.role !== opposite(this.role) || this.p2pReady) throw new Error('Unexpected P2P response.');
        this.p2pReady = true;
        this.emit('transport', { mode: this.transportMode });
        return;
      }
      if (!this.p2pReady) throw new Error('P2P lane not verified.');
    } else {
      if (meta.type === 'hello') {
        if (meta.role !== opposite(this.role) || this.ready) throw new Error('Unexpected pairing response.');
        if (meta.v >= 2) {
          this.peerCaps = {
            v: meta.v,
            maxChunk: Math.min(RELAY_CHUNK, Math.max(LEGACY_CHUNK, Number(meta.maxChunk) || LEGACY_CHUNK)),
            batchAck: Boolean(meta.batchAck),
            p2p: Boolean(meta.p2p),
          };
        }
        this.ready = true;
        this.emit('connected', { code: this.code, mode: this.transportMode });
        if (this.socket && this.role === 'host' && this.peerCaps.p2p) this.startP2PUpgrade();
        return;
      }
      if (!this.ready) throw new Error('Pairing was not verified.');
      if (meta.type === 'p2p-offer') { this.handleP2POffer(meta.sdp); return; }
      if (meta.type === 'p2p-answer') { this.handleP2PAnswer(meta.sdp); return; }
    }

    if (meta.type === 'reply') {
      const request = this.pending.get(meta.request);
      if (request) { this.pending.delete(meta.request); request.resolve(meta); }
      return;
    }
    if (meta.type === 'cancel') {
      if (this.incoming?.id === meta.id) { this.incoming = null; this.emit('cancelled', {}); }
      return;
    }
    if (meta.type === 'offer') {
      if (this.incoming) return this.reply(meta, false, 'Finish or decline the current incoming transfer.');
      if (!/^[a-f0-9-]{36}$/.test(meta.id)) throw new Error('Invalid transfer ID.');
      if (meta.kind === 'text') {
        const limit = this.maxTextBytes;
        if (typeof meta.text !== 'string' || !meta.text || encoder.encode(meta.text).length > limit || meta.text.includes('\0')) {
          return this.reply(meta, false, `Text supports up to ${Math.round(limit / 1024)} KB.`);
        }
      } else if (meta.kind === 'files') {
        validateFiles(meta.files);
        if (meta.files.some(f => !Number.isSafeInteger(f.size) || f.size < 0 || typeof f.name !== 'string' || !f.name || f.name.length > 240 || /[\x00-\x1f/\\]/.test(f.name))) throw new Error('Invalid file details.');
      } else throw new Error('Unsupported transfer.');
      const total = meta.kind === 'files' ? meta.files.reduce((n, f) => n + f.size, 0) : 0;
      this.incoming = { ...meta, total, accepted: false, parts: [], bufParts: [], bufBytes: 0, index: 0, offset: 0, done: 0, filesReceived: [], lastProgressAt: 0 };
      this.emit('offer', meta); return;
    }
    const task = this.incoming;
    if (!task || task.id !== meta.id || !task.accepted) {
      if (meta.request) return this.reply(meta, false, 'Accept the incoming transfer first.', fromP2P);
      return;
    }
    if (meta.type === 'chunk') {
      this.skipEmpty(task);
      const file = task.files[task.index];
      const maxAllowed = fromP2P ? P2P_CHUNK : (this.channel ? P2P_CHUNK : RELAY_CHUNK);
      if (!file || meta.index !== task.index || meta.offset !== task.offset || !bytes.length || bytes.length > maxAllowed || task.offset + bytes.length > file.size) throw new Error('Incomplete or invalid file chunk.');
      // Copy slice out of decrypted ArrayBuffer and coalesce into 4 MB Blobs to avoid thousands of tiny Blob allocations.
      task.bufParts.push(bytes.slice());
      task.bufBytes += bytes.length;
      if (task.bufBytes >= COALESCE_BYTES) flushCoalesced(task);
      task.offset += bytes.length; task.done += bytes.length;
      if (task.done > maxBytes) throw new Error('Files exceed 300 MB in total.');
      this.skipEmpty(task);
      const now = performance.now();
      if (now - task.lastProgressAt >= 80 || task.done >= task.total) {
        task.lastProgressAt = now;
        this.emit('progress', { direction: 'receive', done: task.done, total: task.total });
      }
      if (meta.request) return this.reply(meta, true, undefined, fromP2P);
      return;
    }
    if (meta.type === 'finish') {
      this.skipEmpty(task);
      if (task.index !== task.files.length) throw new Error('Incomplete files.');
      this.incoming = null;
      this.emit('received', { kind: 'files', files: task.filesReceived });
      return this.reply(meta, true, undefined, fromP2P);
    }
    throw new Error('Unsupported transfer message.');
  }

  skipEmpty(task) {
    while (task.index < task.files.length && task.offset === task.files[task.index].size) {
      flushCoalesced(task);
      const file = task.files[task.index];
      task.filesReceived.push(new File(task.parts, file.name, { type: file.type || 'application/octet-stream' }));
      task.parts = []; task.offset = 0; task.index++;
    }
  }

  reply(meta, ok, error, useP2P = false) {
    if (!meta.request) return Promise.resolve();
    return this.frame({ type: 'reply', request: meta.request, ok, error }, undefined, { useP2P });
  }

  async accept(accepted) {
    const task = this.incoming;
    if (!task || task.accepted) return;
    if (!accepted) { this.incoming = null; return this.reply(task, false, 'The other phone declined the transfer.'); }
    task.accepted = true;
    if (task.kind === 'text') {
      this.incoming = null;
      this.emit('received', { kind: 'text', text: task.text });
    }
    return this.reply(task, true);
  }

  ask(meta, bytes, signal, timeout = 60000, options = {}) {
    signal.throwIfAborted();
    const request = randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('The other phone did not respond. Keep both screens open and try again.')), timeout);
      const abort = () => finish(signal.reason || new Error('Transfer cancelled.'));
      const finish = (error, value) => {
        clearTimeout(timer); signal.removeEventListener('abort', abort); this.pending.delete(request);
        if (error) reject(error); else if (!value.ok) reject(new Error(value.error || 'Transfer declined.')); else resolve(value);
      };
      this.pending.set(request, { useP2P: Boolean(options.useP2P), resolve: value => finish(null, value), reject: error => finish(error) });
      signal.addEventListener('abort', abort, { once: true });
      this.frame({ ...meta, request }, bytes, { ...options, signal }).catch(error => finish(error));
    });
  }

  async send(item, signal) {
    if (!this.ready || this.sending) throw new Error('Connect to a phone and finish the current send first.');
    const id = randomId();
    let offer;
    if (item.kind === 'text') {
      const limit = this.maxTextBytes;
      if (!item.text || encoder.encode(item.text).length > limit || item.text.includes('\0')) {
        throw new Error(`Send text up to ${Math.round(limit / 1024)} KB.`);
      }
      offer = { kind: 'text', text: item.text };
    } else {
      validateFiles(item.files);
      offer = { kind: 'files', files: item.files.map(f => ({ name: f.name, size: f.size, type: f.type })) };
    }
    this.sending = id;
    try {
      this.emit('waiting', {});
      await this.ask({ type: 'offer', id, ...offer }, undefined, signal, 120000);
      if (item.kind === 'files') {
        const useP2P = Boolean(this.p2pReady && this.p2pChannel?.readyState === 'open');
        const v2 = this.peerCaps.v >= 2;
        const size = !v2 ? LEGACY_CHUNK : (useP2P || this.channel) ? P2P_CHUNK : Math.min(RELAY_CHUNK, this.peerCaps.maxChunk);
        const batchAck = v2 && this.peerCaps.batchAck;
        const ackEvery = (useP2P || this.channel) ? 16 : 8;
        let done = 0, sentChunks = 0, lastProgressAt = 0;
        const total = item.files.reduce((n, f) => n + f.size, 0);
        const inFlight = [];
        const emitProgress = force => {
          const now = performance.now();
          if (this.sending === id && !signal.aborted && (force || now - lastProgressAt >= 80 || done >= total)) {
            lastProgressAt = now;
            this.emit('progress', { direction: 'send', done, total });
          }
        };
        for (let index = 0; index < item.files.length; index++) {
          const file = item.files[index];
          for (let offset = 0; offset < file.size; offset += size) {
            signal.throwIfAborted();
            const bytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
            sentChunks++;
            const needsAck = !batchAck || (sentChunks % ackEvery === 0);
            if (needsAck) {
              const bytesLen = bytes.length;
              const acknowledged = this.ask({ type: 'chunk', id, index, offset }, bytes, signal, 60000, { useP2P, transferId: id }).then(() => {
                if (!batchAck) { done += bytesLen; emitProgress(false); }
              });
              acknowledged.catch(() => {});
              inFlight.push(acknowledged);
              if (batchAck) { done += bytesLen; emitProgress(false); }
              if (inFlight.length >= (batchAck ? 4 : 8)) await inFlight.shift();
            } else {
              await this.frame({ type: 'chunk', id, index, offset }, bytes, { useP2P, signal, transferId: id });
              done += bytes.length;
              emitProgress(false);
            }
          }
        }
        await Promise.all(inFlight);
        emitProgress(true);
        await this.ask({ type: 'finish', id }, undefined, signal, 60000, { useP2P, transferId: id });
      }
    } catch (error) {
      this.cancelledIds.add(id);
      if (this.cancelledIds.size > 32) this.cancelledIds.delete(this.cancelledIds.values().next().value);
      await this.frame({ type: 'cancel', id }).catch(() => {});
      throw error;
    } finally { this.sending = null; }
  }

  close(message = 'Disconnected. Create or scan a new invitation to share again.') {
    if (this.closed) return;
    this.closed = true; this.ready = false; this.incoming = null;
    this.stopHeartbeat();
    this.teardownP2P();
    for (const pending of Array.from(this.pending.values())) pending.reject(new Error(message));
    this.socket?.close(); this.peer?.close();
    this.emit('disconnected', { message });
  }
}
