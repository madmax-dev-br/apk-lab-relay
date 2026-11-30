// `make start`: pergunta como ligar o relay (plataforma e porta), liga, e acompanha o lab. Com Android, o lab aberto no navegador vira o aparelho APK-LAB do adb e do
// Android Studio assim que se conecta ao relay; o script avisa quando isso acontece e mostra `adb devices -l`.
//
// Sem perguntas (CI, outro script): make start PLATFORM=android|ios|both|none PORT=8787 OPEN_LAB=0|1 LAB_URL=<endereço do lab>
// (o Makefile passa como RELAY_PLATFORM e RELAY_PORT; direto: RELAY_PLATFORM=android RELAY_PORT=8787 node scripts/start.mjs)
// Fora de um terminal interativo, vale o que está salvo (ou o padrão) para o que não vier no ambiente.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const relay = createRequire(import.meta.url)(path.join(root, 'src', 'relay.cjs'));
const saved = relay.loadSettings(process.env.APK_LAB_RELAY_CONFIG_DIR || relay.configDir());
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const env = name => process.env[name]?.trim() || null;   // vazio = não informado
const LAB_URL = env('LAB_URL') || 'https://madmax-dev-br.github.io/apk-browser-lab-site/';
const bold = text => interactive ? `\x1b[1m${text}\x1b[0m` : text, green = text => interactive ? `\x1b[32m${text}\x1b[0m` : text, yellow = text => interactive ? `\x1b[33m${text}\x1b[0m` : text;

const ask = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
const question = async (text, fallback) => { if (!ask) return fallback; const answer = (await ask.question(text)).trim(); return answer || fallback; };

// ---- 1. plataforma ----
const CHOICES = { 1: 'android', 2: 'ios', 3: 'both', 4: 'none' }, LABELS = { android: 'Android', ios: 'iOS', both: 'Android e iOS', none: 'nenhuma (só o relay de requisições)' };
let platform = env('RELAY_PLATFORM')?.toLowerCase();
if (platform && !relay.PLATFORMS.includes(platform)) { console.error(`PLATFORM deve ser ${relay.PLATFORMS.join(', ')}`); process.exit(2); }
if (!platform) {
  const current = relay.PLATFORMS.includes(saved.platform) && saved.platform !== 'none' ? saved.platform : 'android', number = Object.keys(CHOICES).find(key => CHOICES[key] === current);
  console.log(bold('APK Lab Relay') + '\nPara qual plataforma?\n  1) Android  (o lab vira o aparelho APK-LAB do adb e do Android Studio)\n  2) iOS      (o relay também atende o iOS Browser Lab local)\n  3) Os dois\n  4) Nenhuma  (só o relay de requisições)');
  for (;;) { const answer = await question(`Escolha [${number}]: `, number); if (CHOICES[answer]) { platform = CHOICES[answer]; break; } const named = answer.toLowerCase(); if (relay.PLATFORMS.includes(named)) { platform = named; break; } console.log('Responda 1, 2, 3 ou 4.'); }
}
const android = platform === 'android' || platform === 'both';

// ---- 2. porta ----
let port = env('RELAY_PORT') ? Number(env('RELAY_PORT')) : null;
if (port === null) {
  const current = Number.isInteger(saved.port) ? saved.port : relay.DEFAULT_PORT;
  console.log(`\nPorta do relay. Na ${relay.DEFAULT_PORT} o lab acha o relay sozinho; em outra, você cola o endereço em Controls › Network › Proxy and relay.`);
  for (;;) { const answer = await question(`Porta [${current}]: `, String(current)); port = Number(answer); if (Number.isInteger(port) && port >= 1 && port <= 65535) break; console.log('Uma porta de 1 a 65535.'); }
}
if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('PORT deve ser de 1 a 65535'); process.exit(2); }

// ---- 3. adb (Android) ----
function findAdb() {
  const names = process.platform === 'win32' ? ['adb.exe'] : ['adb'];
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Library', 'Android', 'sdk'), path.join(os.homedir(), 'Android', 'Sdk'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')].filter(Boolean);
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), ...sdks.map(sdk => path.join(sdk, 'platform-tools'))]) for (const name of names) { const file = path.join(dir, name); if (dir && existsSync(file)) return file; }
  return null;
}
const adb = android ? findAdb() : null;
if (android) {
  if (adb) {
    const started = spawnSync(adb, ['start-server'], { encoding: 'utf8' });   // com o servidor do adb já rodando, o aparelho aparece no instante em que o lab se conecta
    console.log(started.status === 0 ? `\nadb: ${adb} (servidor ligado)` : yellow(`\nadb: ${adb} não ligou o servidor (${(started.stderr || started.error?.message || '').trim()}); o Android Studio liga o dele e acha o aparelho do mesmo jeito.`));
  } else console.log(yellow('\nadb não encontrado (PATH, ANDROID_HOME, ~/Library/Android/sdk). O aparelho aparece para qualquer adb que rodar nesta máquina, inclusive o do Android Studio.'));
}

// ---- 4. abrir o lab ----
const openLab = env('OPEN_LAB') !== null ? env('OPEN_LAB') !== '0' : android ? /^(s|sim|y|yes)?$/i.test(await question(`\nAbrir o lab no navegador (${LAB_URL})? [S/n]: `, 's')) : false;
ask?.close();

// ---- 5. ligar o relay e acompanhar ----
console.log(`\nLigando: plataforma ${LABELS[platform]}, porta ${port}${android ? ', aparelho adb APK-LAB' : ''}.\n`);
const child = spawn(process.execPath, [path.join(root, 'src', 'relay.cjs'), '--platform', platform, '--port', String(port), '--no-open'], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
const stop = signal => { if (!child.killed) child.kill(signal); };
process.on('SIGINT', () => stop('SIGINT')); process.on('SIGTERM', () => stop('SIGTERM'));
child.on('exit', code => process.exit(code ?? 0));

const status = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/status.json`, { signal: AbortSignal.timeout(1500) })).json(); } catch { return null; } };
let up = false; for (let i = 0; i < 50 && !up; i++) { await new Promise(resolve => setTimeout(resolve, 100)); up = !!(await status()); }
if (!up) { console.error('O relay não respondeu.'); stop('SIGTERM'); process.exit(1); }
if (openLab) { const [command, args] = process.platform === 'darwin' ? ['open', [LAB_URL]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', LAB_URL]] : ['xdg-open', [LAB_URL]]; spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); }
if (android) {
  console.log(`Esperando o lab se conectar ao relay${port === relay.DEFAULT_PORT ? '' : ` (nesta porta, cole ${relay.proxyAddress(port)} em Controls › Network › Proxy and relay)`}...`);
  let was = null;
  setInterval(async () => {
    const adbState = (await status())?.adb; if (!adbState) return;
    const now = adbState.lab && adbState.serial ? adbState.serial : null; if (now === was) return; was = now;
    if (now) {
      console.log(green(`\n✔ Lab conectado: o aparelho ${adbState.name} está no adb como ${now} (127.0.0.1:${adbState.adbPort}).`) + `\n  Use: adb -s ${now} shell ...   (ou só adb ..., se for o único aparelho)\n  Android Studio: aparece na lista de aparelhos como ${adbState.name}.`);
      if (adb) { await new Promise(resolve => setTimeout(resolve, 1500)); const list = spawnSync(adb, ['devices', '-l'], { encoding: 'utf8' }); if (list.stdout) console.log(list.stdout.trimEnd().replace(/^/gm, '  ')); }
    } else console.log(yellow('\nO lab saiu: o aparelho some do adb em alguns segundos, e volta quando a página do lab se conectar de novo.'));
  }, 1000).unref?.();
}
