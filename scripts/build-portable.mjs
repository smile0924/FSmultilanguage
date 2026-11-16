// Builds the no-install Windows package: the site plus the official Node.js runtime in runtime\,
// zipped for a GitHub release. Run `npm run build:portable` on Windows (it uses the tar.exe Windows ships).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = process.env.NODE_VERSION || 'v24.22.2';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const DIST = path.join(ROOT, 'dist');
const CACHE = path.join(DIST, 'cache');
const NAME = 'FSmultilanguage';
const STAGE = path.join(DIST, NAME);
const ZIP = path.join(DIST, `${NAME}-v${pkg.version}-win-x64.zip`);
const APP_FILES = ['public', 'server.js', 'package.json', 'start.bat', 'start-share.bat', 'README.md'];
// Windows' own bsdtar reads and writes zip files; a Git Bash PATH would find GNU tar first, which cannot.
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下載失敗 ${res.status}：${url}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** The official Windows build of Node.js, checked against the SHA-256 list nodejs.org publishes. */
async function nodeRuntime() {
  const base = `https://nodejs.org/dist/${NODE_VERSION}/`;
  const zipName = `node-${NODE_VERSION}-win-x64.zip`;
  const zipPath = path.join(CACHE, zipName);
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(zipPath)) {
    console.log(`下載 ${base}${zipName}`);
    await download(base + zipName, zipPath);
  }
  const sums = await (await fetch(`${base}SHASUMS256.txt`)).text();
  const expected = sums.split('\n').find((l) => l.trim().endsWith(`  ${zipName}`))?.split(/\s+/)[0];
  if (!expected || expected !== sha256(zipPath)) {
    fs.rmSync(zipPath);
    throw new Error(`${zipName} 的 SHA-256 與 nodejs.org 公布的不符，已刪除，請重新執行`);
  }
  console.log(`Node.js ${NODE_VERSION} 檢查碼相符`);
  const dir = path.join(CACHE, `node-${NODE_VERSION}-win-x64`);
  if (!fs.existsSync(path.join(dir, 'node.exe'))) execFileSync(TAR, ['-xf', zipPath, '-C', CACHE]);
  return dir;
}

const GUIDE = `多語系文字比對 v${pkg.version}（免安裝版）

【開始使用】
1. 把整個 ${NAME} 資料夾解壓縮到任意位置（例如桌面）。
   請保持資料夾完整，不要只把 start.bat 拿出來。
2. 雙擊 start.bat，瀏覽器會自動打開 http://localhost:5178
   黑色視窗是網站本身，使用期間請不要關閉。
   用完把瀏覽器裡的網頁關掉，黑色視窗會在幾秒內自動關閉。
3. Windows 若跳出「已保護您的電腦」或安全性警告，點「其他資訊」→「仍要執行」。

【給同網路的同事一起用】
雙擊 start-share.bat，黑色視窗會列出網址（例如 http://192.168.x.x:5178），
把網址給同事用瀏覽器打開即可，同事不用安裝任何東西。
第一次執行時 Windows 防火牆若詢問，勾「私人網路」後按「允許存取」。

【需要的網路】
- 要能連到要檢查的環境（RNG、DEV、STG、FUN、FS LIVE，在網站的「環境」選單切換）才能讀取遊戲內容。
- 圖片文字（OCR）第一次使用會從 cdn.jsdelivr.net 下載辨識模型。

【說明】
完整用法請看同資料夾的 README.md。
內附 Node.js ${NODE_VERSION}（runtime 資料夾，授權見 runtime\\LICENSE.node.txt），不需要另外安裝。
`;

async function main() {
  if (process.platform !== 'win32') console.warn('提醒：這個打包是給 Windows 用的。');
  const runtime = await nodeRuntime();

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE, 'runtime'), { recursive: true });
  for (const f of APP_FILES) fs.cpSync(path.join(ROOT, f), path.join(STAGE, f), { recursive: true });
  // cmd.exe reads batch files most reliably with Windows line endings, whatever the checkout used.
  for (const f of APP_FILES.filter((x) => x.endsWith('.bat'))) {
    const file = path.join(STAGE, f);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
  }
  fs.copyFileSync(path.join(runtime, 'node.exe'), path.join(STAGE, 'runtime', 'node.exe'));
  fs.copyFileSync(path.join(runtime, 'LICENSE'), path.join(STAGE, 'runtime', 'LICENSE.node.txt'));
  // A byte-order mark keeps older Notepad from showing the Chinese as garbage.
  fs.writeFileSync(path.join(STAGE, 'README-portable.txt'), `\ufeff${GUIDE.replace(/\n/g, '\r\n')}`);

  fs.rmSync(ZIP, { force: true });
  execFileSync(TAR, ['-a', '-c', '-f', ZIP, '-C', DIST, NAME]);
  const mb = (fs.statSync(ZIP).size / 1024 / 1024).toFixed(1);
  console.log(`完成：${path.relative(ROOT, ZIP)}（${mb} MB）`);
  console.log(`SHA-256：${sha256(ZIP)}`);
}

// Exit explicitly: a kept-alive download connection has been seen holding the process open after the
// zip was written. The output is flushed first, since a pipe may still be taking it.
main().then(
  () => process.stdout.write('', () => process.exit(0)),
  (err) => {
    console.error(err.message || err);
    process.exit(1);
  },
);
