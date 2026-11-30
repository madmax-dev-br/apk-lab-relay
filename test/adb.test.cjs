'use strict';
// The adb device (src/adb.cjs): the lab's side is a WebSocket client on /adb, adb's side a TCP client speaking the ADB transport protocol to the emulator port, as the adb server does.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createRelay } = require('../src/relay.cjs');
const { adbPacket, adbDecoder, parseService, bannerOf } = require('../src/adb.cjs');

const ORIGIN = 'http://127.0.0.1:8765';
const A_CNXN = 0x4e584e43, A_OPEN = 0x4e45504f, A_OKAY = 0x59414b4f, A_CLSE = 0x45534c43, A_WRTE = 0x45545257;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, ms = 3000) { const end = Date.now() + ms; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`timed out: ${what}`); await wait(20); } }

/** A relay with the device on a spare emulator port (no adb server is told: port 9 refuses). */
async function relay(options = {}) {
  const server = createRelay({ origins: [ORIGIN], platform: 'android', adb: { port: 5579, adbServerPort: 9, graceMs: 100, ...options } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}
/** A fake lab page: answers shell commands from `commands` and keeps files in memory. */
function lab(port, { commands = {}, files = new Map() } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/adb`, { headers: { origin: ORIGIN } }); ws.binaryType = 'arraybuffer';
  const state = { ws, ready: null, messages: [], files, writes: new Map(), stdin: [] };
  const say = value => ws.send(JSON.stringify(value));
  const bytes = (kind, id, data) => { const body = Buffer.from(data), frame = Buffer.alloc(5 + body.length); frame[0] = kind; frame.writeUInt32BE(id, 1); body.copy(frame, 5); ws.send(frame); };
  ws.onopen = () => say({ t: 'hello', v: 1, props: { 'ro.build.version.sdk': '34' } });
  ws.onmessage = event => {
    if (typeof event.data !== 'string') {
      const data = Buffer.from(event.data), id = data.readUInt32BE(1), body = data.subarray(5), write = state.writes.get(id);
      if (!write) { state.stdin.push(body.toString()); return; }
      write.chunks.push(body); write.got += body.length;
      if (write.got >= write.size) { state.writes.delete(id); files.set(write.path, Buffer.concat(write.chunks)); say({ t: 'file', id, ok: true }); }
      return;
    }
    const message = JSON.parse(event.data); state.messages.push(message);
    if (message.t === 'ready') state.ready = message;
    if (message.t === 'open') {
      if (message.kind === 'service') return say({ t: 'refuse', id: message.id, message: 'not here' });
      const answer = commands[message.command]; if (!answer) return say({ t: 'refuse', id: message.id });
      say({ t: 'ok', id: message.id }); if (answer.out) bytes(2, message.id, answer.out); if (answer.err) bytes(3, message.id, answer.err);
      if (answer.code !== undefined) say({ t: 'exit', id: message.id, code: answer.code });
    }
    if (message.t === 'file') {
      const file = files.get(message.path);
      if (message.op === 'stat') return say(file ? { t: 'file', id: message.id, ok: true, mode: 0o100644, size: file.length, mtime: 5 } : message.path === '/sdcard' ? { t: 'file', id: message.id, ok: true, mode: 0o40771, size: 0, mtime: 5 } : { t: 'file', id: message.id, ok: false, message: 'No such file' });
      if (message.op === 'list') return say({ t: 'file', id: message.id, ok: true, entries: [...files].map(([name, data]) => ({ name: name.split('/').pop(), mode: 0o100644, size: data.length, mtime: 5 })) });
      if (message.op === 'read') { if (!file) return say({ t: 'file', id: message.id, ok: false, message: 'No such file' }); say({ t: 'file', id: message.id, ok: true, size: file.length }); for (let at = 0; at < file.length; at += 70000) bytes(2, message.id, file.subarray(at, at + 70000)); return; }
      if (message.op === 'write') { state.writes.set(message.id, { path: message.path, size: message.size, got: 0, chunks: [] }); if (!message.size) { state.writes.delete(message.id); files.set(message.path, Buffer.alloc(0)); say({ t: 'file', id: message.id, ok: true }); } }
    }
    if (message.t === 'console') say({ t: 'console', id: message.id, ok: true, text: `did ${message.command}` });
  };
  return state;
}
/** The adb server's side of one connection: connect(), open(service) -> stream with read helpers. */
async function adbHost(adbPort) {
  const socket = net.connect({ host: '127.0.0.1', port: adbPort }); await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const decode = adbDecoder(), packets = [], streams = new Map(); let nextId = 100, closed = false;
  socket.on('data', chunk => { for (const packet of decode(chunk)) { packets.push(packet); const stream = streams.get(packet.arg1);
    if (stream && packet.command === A_WRTE) { stream.data.push(packet.data); socket.write(adbPacket(A_OKAY, packet.arg1, packet.arg0)); }
    if (stream && packet.command === A_OKAY) { stream.remote = packet.arg0; stream.okays++; }
    if (stream && packet.command === A_CLSE) stream.closed = true; } });
  socket.on('close', () => { closed = true; });
  socket.write(adbPacket(A_CNXN, 0x01000001, 256 * 1024, Buffer.from('host::features=shell_v2\0')));
  const banner = await until(() => packets.find(packet => packet.command === A_CNXN), 'CNXN');
  return {
    banner: banner.data.toString(), get closed() { return closed; }, socket,
    open(service) {
      const local = nextId++, stream = { local, remote: 0, okays: 0, data: [], closed: false };
      streams.set(local, stream); socket.write(adbPacket(A_OPEN, local, 0, Buffer.from(`${service}\0`)));
      stream.write = async bytes => { await until(() => stream.remote, 'stream accepted'); const before = stream.okays; socket.write(adbPacket(A_WRTE, local, stream.remote, Buffer.from(bytes))); await until(() => stream.okays > before, 'write acknowledged'); };
      stream.bytes = () => Buffer.concat(stream.data);
      return stream;
    },
  };
}
/** Shell protocol v2 packets -> { out, err, code }. */
function shellV2(bytes) {
  const result = { out: '', err: '', code: null };
  for (let at = 0; at + 5 <= bytes.length;) { const id = bytes[at], length = bytes.readUInt32LE(at + 1), body = bytes.subarray(at + 5, at + 5 + length); at += 5 + length;
    if (id === 1) result.out += body; else if (id === 2) result.err += body; else if (id === 3) result.code = body[0]; }
  return result;
}
const syncRequest = (id, text) => { const body = Buffer.from(text), head = Buffer.alloc(8); head.write(id, 0, 'latin1'); head.writeUInt32LE(body.length, 4); return Buffer.concat([head, body]); };

test('services: shell (v1, v2, pty), exec, sync and the rest', () => {
  assert.deepEqual(parseService('shell,v2,raw:ls -l'), { kind: 'shell', command: 'ls -l', v2: true, pty: false, term: null });
  assert.deepEqual(parseService('shell,v2,TERM=xterm-256color,pty:'), { kind: 'shell', command: '', v2: true, pty: true, term: 'xterm-256color' });
  assert.deepEqual(parseService('shell:'), { kind: 'shell', command: '', v2: false, pty: true, term: null }, 'a v1 shell without a command is interactive');
  assert.deepEqual(parseService('exec:screencap -p'), { kind: 'exec', command: 'screencap -p' });
  assert.deepEqual(parseService('sync:'), { kind: 'sync' });
  assert.deepEqual(parseService('track-jdwp'), { kind: 'service', service: 'track-jdwp' });
  const banner = bannerOf('APK-LAB', { 'ro.build.fingerprint': 'lab/sdk:13/TQ:user/release-keys', 'ro.build.version.sdk': '33' }).toString();
  assert.equal(banner.split(':').length, 3, 'the adb server splits the banner at ":": a value never adds a piece'); assert.match(banner, /;features=shell_v2$/);
});

test('the device: listed while a lab page holds /adb, shell v2 with exit codes, v1 shell, refused services, the console, gone after the lab leaves', async () => {
  const { server, port } = await relay();
  try {
    const hello = await (await fetch(`http://127.0.0.1:${port}/hello`, { headers: { origin: ORIGIN } })).json();
    assert.ok(hello.features.includes('adb')); assert.deepEqual(hello.platforms, ['android']); assert.equal(hello.adb.lab, false);
    await assert.rejects(adbHost(5579), 'no lab page: nothing listens on the emulator port');
    const page = lab(port, { commands: { 'echo hi': { out: 'hi\n', code: 0 }, 'false': { err: 'nope\n', code: 3 }, 'getprop': { out: '[x]: [y]\n', code: 0 } } });
    const ready = await until(() => page.ready, 'ready');
    assert.deepEqual([ready.serial, ready.adbPort, ready.consolePort, ready.name, ready.props['ro.boot.qemu.avd_name']], ['emulator-5578', 5579, 5578, 'APK-LAB', 'APK-LAB']);
    const host = await adbHost(5579);
    assert.match(host.banner, /^device::ro\.product\.name=APK-LAB;ro\.product\.model=APK-LAB;ro\.product\.device=APK-LAB;ro\.build\.version\.sdk=34;features=shell_v2/);
    const echo = host.open('shell,v2,raw:echo hi'); await until(() => echo.closed, 'echo closed');
    assert.deepEqual(shellV2(echo.bytes()), { out: 'hi\n', err: '', code: 0 });
    const failing = host.open('shell,v2,raw:false'); await until(() => failing.closed, 'false closed');
    assert.deepEqual(shellV2(failing.bytes()), { out: '', err: 'nope\n', code: 3 });
    const v1 = host.open('shell:getprop'); await until(() => v1.closed, 'v1 closed'); assert.equal(v1.bytes().toString(), '[x]: [y]\n', 'v1: the raw output');
    const jdwp = host.open('track-jdwp'); await until(() => jdwp.closed, 'refused'); assert.equal(jdwp.remote, 0, 'a refused service is closed without an OKAY');
    assert.equal(server.adbStatus().hosts, 1);
    const consoleText = await new Promise(resolve => { const socket = net.connect(5578, '127.0.0.1'); let text = ''; socket.on('data', chunk => { text += chunk; }); socket.on('close', () => resolve(text)); socket.write('avd name\ngeo fix 1 2\nquit\n'); });
    assert.match(consoleText, /APK-LAB\r\nOK\r\n/); assert.match(consoleText, /did geo fix 1 2\r\nOK\r\n/);
    page.ws.close();
    await until(() => host.closed, 'the adb connection dropped after the grace');
    await assert.rejects(adbHost(5579), 'the device is gone');
  } finally { server.close(); }
});

test('sync: push (STAT + SEND in chunks), pull (RECV), LIST, a missing file', async () => {
  const { server, port } = await relay(), files = new Map([['/sdcard/a.txt', Buffer.from('hello')]]);
  try {
    const page = lab(port, { files }); await until(() => page.ready, 'ready');
    const host = await adbHost(5579), sync = host.open('sync:');
    const big = Buffer.alloc(200000, 7); big[12345] = 1;
    const data = []; for (let at = 0; at < big.length; at += 65536) { const part = big.subarray(at, at + 65536), head = Buffer.alloc(8); head.write('DATA', 0, 'latin1'); head.writeUInt32LE(part.length, 4); data.push(head, part); }
    const done = Buffer.alloc(8); done.write('DONE', 0, 'latin1'); done.writeUInt32LE(99, 4);
    await sync.write(syncRequest('STAT', '/sdcard')); await until(() => sync.bytes().length >= 16, 'STAT');
    assert.equal(sync.bytes().readUInt32LE(4), 0o40771, 'a folder');
    sync.data.length = 0;
    await sync.write(Buffer.concat([syncRequest('SEND', '/sdcard/big.bin,33188'), ...data.slice(0, 2)])); await sync.write(Buffer.concat([...data.slice(2), done]));
    await until(() => sync.bytes().length >= 8, 'SEND answer'); assert.equal(sync.bytes().toString('latin1', 0, 4), 'OKAY');
    assert.ok(files.get('/sdcard/big.bin').equals(big), 'the lab got the bytes');
    sync.data.length = 0;
    await sync.write(syncRequest('RECV', '/sdcard/big.bin')); await until(() => sync.bytes().subarray(-8).toString('latin1', 0, 4) === 'DONE', 'RECV');
    const received = []; let bytes = sync.bytes(); for (let at = 0; bytes.toString('latin1', at, at + 4) === 'DATA';) { const n = bytes.readUInt32LE(at + 4); received.push(bytes.subarray(at + 8, at + 8 + n)); at += 8 + n; }
    assert.ok(Buffer.concat(received).equals(big), 'pull returns the same bytes');
    sync.data.length = 0;
    await sync.write(syncRequest('RECV', '/sdcard/none')); await until(() => sync.bytes().length >= 8, 'RECV fail');
    assert.equal(sync.bytes().toString('latin1', 0, 4), 'FAIL'); assert.match(sync.bytes().toString('utf8', 8), /No such file/);
    sync.data.length = 0;
    await sync.write(syncRequest('LIST', '/sdcard')); await until(() => sync.bytes().subarray(-20).toString('latin1', 0, 4) === 'DONE', 'LIST');
    bytes = sync.bytes(); assert.equal(bytes.toString('latin1', 0, 4), 'DENT'); assert.ok(bytes.includes(Buffer.from('a.txt')) && bytes.includes(Buffer.from('big.bin')));
    await sync.write(syncRequest('QUIT', '')); await until(() => sync.closed, 'QUIT closes the stream');
  } finally { server.close(); }
});

test('stdin goes to the lab, a second lab page takes the device over, other pages and a relay without android are refused', async () => {
  const { server, port } = await relay();
  try {
    const first = lab(port, { commands: { cat: { out: '' } } }); await until(() => first.ready, 'ready');
    const host = await adbHost(5579), cat = host.open('shell,v2,raw:cat');
    const packet = Buffer.alloc(5 + 3); packet[0] = 0; packet.writeUInt32LE(3, 1); packet.write('abc', 5);
    const eof = Buffer.alloc(5); eof[0] = 4;
    await cat.write(Buffer.concat([packet, eof])); await until(() => first.stdin.join('') === 'abc' && first.messages.some(m => m.t === 'eof'), 'stdin and eof reached the lab');
    const second = lab(port); await until(() => second.ready, 'second ready');
    await until(() => first.messages.some(m => m.t === 'replaced'), 'the first page is told'); await until(() => cat.closed, 'its streams are closed');
    assert.equal(server.adbStatus().lab, true);
    const stranger = await new Promise(resolve => { const ws = new WebSocket(`ws://127.0.0.1:${port}/adb`, { headers: { origin: 'https://evil.example' } }); ws.onopen = () => resolve('open'); ws.onerror = () => resolve('refused'); });
    assert.equal(stranger, 'refused');
  } finally { server.close(); }
  const plain = createRelay({ origins: [ORIGIN] }); await new Promise(resolve => plain.listen(0, '127.0.0.1', resolve));
  try {
    const refused = await new Promise(resolve => { const ws = new WebSocket(`ws://127.0.0.1:${plain.address().port}/adb`, { headers: { origin: ORIGIN } }); ws.onopen = () => resolve('open'); ws.onerror = () => resolve('refused'); });
    assert.equal(refused, 'refused', 'without --platform android there is no device');
  } finally { plain.close(); }
});
