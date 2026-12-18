import { PhoneSession, readInvitation } from './phone-transport.mjs';
import { validateFiles } from './transport.mjs';
import { showFiles, clearFiles } from './files.mjs';
import { drawQR, readQR, readQRPhoto } from './phone-qr.mjs';
import { prepareOffline } from './offline.mjs';
import { setupPickers, describeSelection } from './ui.mjs';

setupPickers();

const byId = id => document.getElementById(id);
let session, activeSend, selected = [], camera, preparing = false, hasReceived = false;
let sendStart = 0, receiveStart = 0;

function say(message, error = false) {
  const status = byId('status'); status.textContent = message; status.hidden = !message; status.toggleAttribute('data-error', error);
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Clipboard timed out.')), ms)),
  ]);
}

function transportLabel(mode) {
  if (mode === 'p2p') return 'Connected · Direct Wi-Fi (Fast)';
  if (mode === 'offline') return 'Connected · Direct Wi-Fi';
  return 'Connected · Online relay';
}

function formatRate(done, startedAt) {
  const secs = (performance.now() - startedAt) / 1000;
  if (secs < 0.15 || done < 64 * 1024) return '';
  const mbps = done / 1024 / 1024 / secs;
  return ` · ${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} MB/s`;
}

function render() {
  const connected = Boolean(session?.ready);
  byId('phone-transfers').hidden = !connected && !hasReceived;
  byId('phone-connected').hidden = !connected;
  byId('phone-setup').hidden = connected;
  byId('disconnect-phone').hidden = !session;
  for (const id of ['create-phone', 'scan-phone', 'choose-phone-qr', 'join-phone-button', 'phone-mode']) byId(id).disabled = preparing;
  for (const id of ['phone-send-text', 'phone-paste', 'phone-files', 'phone-photos']) byId(id).disabled = Boolean(activeSend) || !connected;
  byId('phone-send-files').disabled = Boolean(activeSend) || !connected || !selected.length;
  byId('phone-cancel-send').hidden = !activeSend;
  for (const button of document.querySelectorAll('[data-pick]')) button.disabled = byId(button.dataset.pick).disabled;
}

function createSession() {
  stopCamera(); session?.close();
  const next = new PhoneSession(); session = next;
  byId('invitation').hidden = true;
  byId('phone-offer').hidden = true;
  byId('phone-received-text').hidden = true; clearFiles();
  hasReceived = false;
  byId('phone-send-status').textContent = ''; byId('phone-receive-status').textContent = '';
  next.addEventListener('connected', ({ detail }) => {
    if (session !== next) return;
    byId('phone-code').textContent = detail.code;
    const badge = byId('phone-transport-badge');
    if (badge) badge.textContent = transportLabel(detail.mode);
    byId('invitation-link').value = '';
    byId('invitation').hidden = true;
    say('Connected. Check the code on both phones before sharing.'); render();
  });
  next.addEventListener('transport', ({ detail }) => {
    if (session !== next) return;
    const badge = byId('phone-transport-badge');
    if (badge) badge.textContent = transportLabel(detail.mode);
  });
  next.addEventListener('disconnected', ({ detail }) => {
    if (session !== next) return;
    activeSend?.abort(new Error(detail.message));
    byId('phone-offer').hidden = true;
    byId('phone-receive-progress').hidden = true;
    session = undefined; byId('invitation').hidden = true;
    // Received files stay visible after disconnecting until another session starts.
    byId('phone-transfers').hidden = false;
    byId('phone-connected').hidden = true; byId('phone-setup').hidden = false;
    byId('disconnect-phone').hidden = true;
    say(detail.message, true);
    render();
  });
  next.addEventListener('offer', ({ detail }) => {
    if (session !== next) return;
    receiveStart = performance.now();
    const autoAccept = byId('phone-auto-accept')?.checked;
    if (autoAccept) {
      byId('phone-offer').hidden = true;
      byId('phone-receive-status').textContent = detail.kind === 'text' ? 'Receiving text…' : `Receiving ${detail.files.length} file(s)…`;
      next.accept(true).catch(error => say(error.message, true));
      return;
    }
    byId('phone-offer-description').textContent = detail.kind === 'text'
      ? `Text from the other phone: ${detail.text.slice(0, 180)}`
      : `${detail.files.length} file(s) · ${(detail.files.reduce((sum, f) => sum + f.size, 0) / 1024 / 1024).toFixed(1)} MB\n${detail.files.map(f => f.name).join(', ')}`;
    const offerBox = byId('phone-offer');
    offerBox.hidden = false;
    byId('phone-receive-status').textContent = hasReceived ? 'Save previous files first. Accepting another file transfer replaces the previous received file list.' : 'Incoming transfer — tap Accept above.';
    offerBox.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  });
  next.addEventListener('waiting', () => {
    if (session !== next) return;
    sendStart = performance.now();
    byId('phone-send-status').textContent = 'Waiting for the other phone to accept…';
  });
  next.addEventListener('progress', ({ detail }) => {
    if (session !== next) return;
    if (detail.direction === 'send' && !sendStart) sendStart = performance.now();
    if (detail.direction === 'receive' && !receiveStart) receiveStart = performance.now();
    const progress = byId(`phone-${detail.direction}-progress`);
    progress.hidden = false; progress.value = detail.total ? detail.done * 100 / detail.total : 100;
    const rate = formatRate(detail.done, detail.direction === 'send' ? sendStart : receiveStart);
    byId(`phone-${detail.direction}-status`).textContent = `${detail.direction === 'send' ? 'Sending' : 'Receiving'} ${(detail.done / 1024 / 1024).toFixed(1)} of ${(detail.total / 1024 / 1024).toFixed(1)} MB${rate}`;
  });
  next.addEventListener('received', ({ detail }) => {
    if (session !== next) return;
    hasReceived = true;
    byId('phone-offer').hidden = true; byId('phone-receive-progress').hidden = true;
    if (detail.kind === 'text') {
      byId('phone-incoming').value = detail.text; byId('phone-received-text').hidden = false;
      byId('phone-receive-status').textContent = 'Text received. Tap Copy text to paste it in another app.';
      byId('phone-received-text').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    } else {
      showFiles(detail.files, say);
      const total = detail.files.reduce((n, f) => n + f.size, 0);
      const rate = formatRate(total, receiveStart);
      byId('phone-receive-status').textContent = `Files received${rate}. Save or share them before closing this screen.`;
      byId('received-files').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  });
  next.addEventListener('cancelled', () => {
    if (session !== next) return;
    byId('phone-offer').hidden = true; byId('phone-receive-progress').hidden = true;
    byId('phone-receive-status').textContent = 'The sender cancelled. No partial files were saved.';
  });
  render(); return next;
}

async function prepare(operation) {
  if (preparing || activeSend) return;
  preparing = true; render();
  try { await operation(); }
  catch (error) { session?.close(error.message || 'Could not connect. Try a new invitation.'); say(error.message, true); }
  finally { preparing = false; render(); }
}

function showInvitation(link, answer = false) {
  byId('invitation-title').textContent = answer ? 'Return QR' : 'Your private invitation';
  byId('invitation-link').value = link;
  byId('invitation-note').textContent = answer ? 'Scan this with the first phone to connect.' : byId('phone-mode').value === 'offline' ? 'Scan on the other phone. Then scan its return QR here.' : 'Scan this QR or share the private link.';
  drawQR(byId('invitation-qr'), link);
  if (byId('invitation-qr').hidden) byId('invitation-note').textContent += ' The code is too large for one QR; copy the pairing code instead.';
  byId('invitation').hidden = false;
}

byId('create-phone').addEventListener('click', () => prepare(async () => {
  const next = createSession(); say('Creating an invitation…');
  const link = byId('phone-mode').value === 'offline' ? await next.offline() : await next.online('host');
  if (session !== next || next.closed) return;
  showInvitation(link); say('Invitation ready. Connect the other phone.');
}));

async function join(value) {
  stopCamera();
  return prepare(async () => {
    const invitation = await readInvitation(value);
    if (invitation.kind === 'answer') {
      if (!session) throw new Error('Create an offline invitation on this phone before scanning its return QR.');
      say('Connecting locally…'); await session.answer(invitation); return;
    }
    const next = createSession();
    byId('phone-mode').value = invitation.kind === 'offer' ? 'offline' : 'online'; updateMode();
    say('Connecting to the other phone…');
    if (invitation.kind === 'offer') showInvitation(await next.offline(invitation), true);
    else await next.online('guest', invitation.secret);
  });
}

byId('join-phone').addEventListener('submit', event => { event.preventDefault(); const value = byId('join-phone-link').value; byId('join-phone-link').value = ''; join(value); });

function updateMode() {
  byId('mode-note').textContent = byId('phone-mode').value === 'offline' ? 'Same Wi-Fi or hotspot. Open online once first.' : 'Works anywhere. Automatically uses direct Wi-Fi speed on the same network.';
}
byId('phone-mode').addEventListener('change', updateMode);

byId('copy-invitation').addEventListener('click', async () => {
  const link = byId('invitation-link').value;
  try {
    if (window.ClipBridgePhone?.copyText) window.ClipBridgePhone.copyText(link);
    else await withTimeout(navigator.clipboard.writeText(link), 2500);
    say('Invitation copied. Share it only with the intended phone.');
  } catch {
    byId('invitation-link').closest('details').open = true;
    byId('invitation-link').select();
    say('Select the invitation and use Copy.');
  }
});

byId('share-invitation').hidden = !(navigator.share || window.ClipBridgePhone?.shareText);
byId('share-invitation').addEventListener('click', async () => {
  const link = byId('invitation-link').value;
  try {
    if (window.ClipBridgePhone?.shareText) {
      window.ClipBridgePhone.shareText('ClipBridge phone invitation', link);
    } else {
      await navigator.share({ title: 'ClipBridge phone invitation', text: 'Open this invitation in ClipBridge. Keep both phones open.', url: link });
    }
  } catch (error) { if (error.name !== 'AbortError') say('Use Copy invitation instead.', true); }
});

async function send(item) {
  if (activeSend || !session?.ready) return;
  if (item.kind === 'text' && !item.text) {
    byId('phone-send-status').textContent = 'Enter some text first.';
    return;
  }
  const controller = new AbortController(); activeSend = controller; sendStart = 0; render();
  const timeout = setTimeout(() => controller.abort(new Error('Transfer timed out. Keep both phones open and try again.')), 30 * 60 * 1000);
  try {
    await session.send(item, controller.signal);
    const rate = item.kind === 'files' ? formatRate(item.files.reduce((n, f) => n + f.size, 0), sendStart) : '';
    byId('phone-send-status').textContent = `Received by the other phone${rate}.`;
    if (item.kind === 'text' && byId('phone-draft').value === item.text) byId('phone-draft').value = '';
  } catch (error) {
    byId('phone-send-status').textContent = error.message || 'Could not send. Check the other phone before retrying.';
  } finally {
    clearTimeout(timeout); activeSend = undefined; byId('phone-send-progress').hidden = true; render();
  }
}

byId('phone-send-text').addEventListener('click', () => send({ kind: 'text', text: byId('phone-draft').value }));
byId('phone-send-files').addEventListener('click', () => send({ kind: 'files', files: selected }));
for (const id of ['phone-files', 'phone-photos']) byId(id).addEventListener('change', event => {
  try { const files = Array.from(event.target.files); validateFiles(files); selected = files; describeSelection(files, byId('phone-selection')); }
  catch (error) { selected = []; byId('phone-selection').textContent = ''; say(error.message, true); }
  render();
});
byId('phone-draft').addEventListener('paste', event => {
  const files = Array.from(event.clipboardData?.files || []);
  if (files.length) { event.preventDefault(); send({ kind: 'files', files }); }
});

byId('phone-paste').addEventListener('click', async () => {
  if (activeSend || !session?.ready) return;
  try {
    if (window.ClipBridgePhone?.readText) {
      const text = window.ClipBridgePhone.readText();
      if (text) return send({ kind: 'text', text });
      say('Clipboard is empty or has no text. Paste into the text box or choose a photo/file.', true);
      return;
    }
    if (navigator.clipboard?.read) {
      const values = await withTimeout(navigator.clipboard.read(), 2500);
      const image = values.find(v => v.types.includes('image/png'));
      if (image) return send({ kind: 'files', files: [new File([await image.getType('image/png')], 'Pasted photo.png', { type: 'image/png' })] });
    }
    const text = await withTimeout(navigator.clipboard.readText(), 2500);
    if (!text) { say('Clipboard is empty.', true); return; }
    send({ kind: 'text', text });
  } catch { say('Paste into the text field or choose a photo or file.', true); }
});

byId('phone-cancel-send').addEventListener('click', () => activeSend?.abort(new Error('Transfer cancelled. Check the other phone before retrying.')));

for (const [id, accept] of [['phone-accept', true], ['phone-decline', false]]) byId(id).addEventListener('click', async () => {
  byId('phone-offer').hidden = true;
  if (accept) {
    receiveStart = performance.now();
    byId('phone-receive-status').textContent = 'Accepting transfer…';
  }
  try { await session?.accept(accept); if (!accept) byId('phone-receive-status').textContent = 'Transfer declined.'; }
  catch (error) { say(error.message, true); }
});

byId('phone-copy-text').addEventListener('click', async () => {
  const text = byId('phone-incoming').value;
  try {
    if (window.ClipBridgePhone?.copyText) window.ClipBridgePhone.copyText(text);
    else await withTimeout(navigator.clipboard.writeText(text), 2500);
    say('Text copied.');
  } catch { byId('phone-incoming').select(); say('Select the text and use Copy.'); }
});

byId('disconnect-phone').addEventListener('click', () => { stopCamera(); session?.close(); render(); });

function stopCamera() {
  if (!camera) return;
  clearTimeout(camera.timer); clearTimeout(camera.timeout); camera.stream?.getTracks().forEach(t => t.stop()); camera = undefined;
  byId('phone-camera').hidden = true; byId('phone-camera-view').srcObject = null;
}
byId('close-phone-camera').addEventListener('click', stopCamera);
byId('scan-phone').addEventListener('click', async () => {
  if (camera) return;
  const scan = {}; camera = scan;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    if (camera !== scan) { stream.getTracks().forEach(t => t.stop()); return; }
    scan.stream = stream;
    const video = byId('phone-camera-view'); video.srcObject = stream; byId('phone-camera').hidden = false; await video.play();
    const tick = () => {
      if (camera !== scan) return;
      if (video.readyState >= 2) {
        try {
          const value = readQR(video, video.videoWidth, video.videoHeight, 640);
          if (value) { stopCamera(); join(value); return; }
        } catch { /* Wait for a clear frame. */ }
      }
      scan.timer = setTimeout(tick, 220);
    };
    scan.timer = setTimeout(tick, 220);
    scan.timeout = setTimeout(() => { stopCamera(); say('No QR found. Move closer, choose a QR photo, or paste the invitation.', true); }, 45000);
  } catch { stopCamera(); say('Camera unavailable. Allow camera access, choose a QR photo, or paste the invitation.', true); }
});

byId('choose-phone-qr').addEventListener('click', () => { stopCamera(); byId('phone-qr-photo').click(); });
byId('phone-qr-photo').addEventListener('change', async event => {
  const file = event.target.files[0]; if (!file) return;
  try { const value = await readQRPhoto(file); if (!value) throw new Error('No QR found. Choose a closer photo or paste the invitation.'); await join(value); }
  catch (error) { say(error.message, true); }
  finally { event.target.value = ''; }
});

window.addEventListener('pagehide', () => { stopCamera(); activeSend?.abort(); session?.close(); });
prepareOffline(message => { byId('offline-ready').textContent = message; });
updateMode();
render();

function useInvitation() {
  if (!location.hash) return;
  const value = location.href; history.replaceState(null, '', location.pathname); join(value);
}
window.addEventListener('hashchange', useInvitation);
useInvitation();
