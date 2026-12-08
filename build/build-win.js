'use strict';
/**
 * 云端翻译 · Windows 打包脚本
 * 在 Linux/macOS/Windows 上均可运行：
 *   1) 下载对应版本的 Electron Windows 运行时
 *   2) 组装应用目录（CloudTranslate.exe + resources/app）
 *   3) 用 resedit 写入 exe 图标与版本信息（纯 JS，无需 Wine）
 *   4) 用 NSIS 生成 Windows 安装包
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = __dirname;
const CACHE = path.join(BUILD, 'cache');
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(BUILD, 'win-unpacked');
const APP_DIR = path.join(UNPACKED, 'resources', 'app');

const pkg = require(path.join(ROOT, 'package.json'));
const electronVersion = require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version;
const VERSION = pkg.version;

const log = (...a) => console.log('[build]', ...a);
const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true });

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const partial = `${dest}.part`;
    try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
    const get = (u, redirects = 0) => {
      if (redirects > 5) return reject(new Error('下载重定向次数过多'));
      https.get(u, { headers: { 'User-Agent': 'helloworld-build' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return get(new URL(res.headers.location, u).toString(), redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
          return reject(new Error(`下载失败 ${res.statusCode}: ${u}`));
        }
        const file = fs.createWriteStream(partial);
        res.pipe(file);
        file.on('finish', () => file.close(() => { fs.renameSync(partial, dest); resolve(); }));
        file.on('error', (error) => { try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ } reject(error); });
      }).on('error', (error) => { try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ } reject(error); });
    };
    get(url);
  });
}

// 主进程 require 的本地模块必须全部进包，漏一个安装版就会启动即崩。
const APP_FILES = ['main.js', 'preload.js', 'translator-engine.js', 'quota-ledger.js', 'cloud-account-service.js', 'windows-protection.js', 'media-ocr.js', 'signal-cdp.js', 'signal-lifecycle.js', 'signal-confirm-preload.js', 'update-download.js', 'window-visibility.js'];

function copyApp() {
  fs.mkdirSync(APP_DIR, { recursive: true });
  for (const item of APP_FILES) {
    fs.copyFileSync(path.join(ROOT, item), path.join(APP_DIR, item));
  }
  for (const item of APP_FILES) {
    if (!fs.existsSync(path.join(APP_DIR, item))) throw new Error(`打包缺少应用模块：${item}`);
  }
  // Signal 翻译桥只打包运行脚本，不包含源码说明与测试文件。
  fs.mkdirSync(path.join(APP_DIR, 'native'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'native', 'signal-translation-bridge.ps1'), path.join(APP_DIR, 'native', 'signal-translation-bridge.ps1'));
  fs.copyFileSync(path.join(ROOT, 'native', 'focus-policy.js'), path.join(APP_DIR, 'native', 'focus-policy.js'));
  for (const dir of ['src', 'assets']) {
    fs.cpSync(path.join(ROOT, dir), path.join(APP_DIR, dir), { recursive: true });
  }
  // 运行时的 package.json：去掉开发依赖与脚本
  const runtimePkg = {
    name: pkg.name,
    productName: pkg.productName,
    version: pkg.version,
    description: pkg.description,
    main: pkg.main,
    author: pkg.author,
    license: pkg.license
  };
  fs.writeFileSync(path.join(APP_DIR, 'package.json'), JSON.stringify(runtimePkg, null, 2));
}

function patchExe(exePath) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = require('resedit');
  const exe = NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = NtExecutableResource.from(exe);

  // 图标
  const icoData = Data.IconFile.from(fs.readFileSync(path.join(BUILD, 'icon.ico')));
  const groups = Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = groups.length ? groups[0].id : 1;
  const groupLang = groups.length ? groups[0].lang : 1033;
  Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    groupId,
    groupLang,
    icoData.icons.map((i) => i.data)
  );

  // 版本信息
  const viList = Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length) {
    viList[0].setStringValues({ lang: 1033, codepage: 1200 }, {
      CompanyName: 'Cloud Translate Studio',
      FileDescription: '云端翻译',
      FileVersion: `${VERSION}.0`,
      InternalName: 'CloudTranslate',
      LegalCopyright: 'Copyright (c) 2026 Cloud Translate Studio',
      OriginalFilename: 'CloudTranslate.exe',
      ProductName: '云端翻译',
      ProductVersion: `${VERSION}.0`
    });
    viList[0].outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  log('exe 图标与版本信息已写入');
}

function buildNsis() {
  const outFile = path.join(DIST, `CloudTranslate-Setup-${VERSION}.exe`);
  rmrf(outFile);
  const args = [
    '-INPUTCHARSET', 'UTF8',
    `-DOUT_FILE=${outFile}`,
    `-DAPP_DIR=${UNPACKED}`,
    `-DAPP_VERSION=${VERSION}`,
    `-DAPP_VERSION4=${VERSION}.0`,
    `-DICON_FILE=${path.join(BUILD, 'icon.ico')}`,
    `-DWELCOME_BMP=${path.join(BUILD, 'installer', 'welcome.bmp')}`,
    `-DHEADER_BMP=${path.join(BUILD, 'installer', 'header.bmp')}`,
    path.join(BUILD, 'installer', 'installer.nsi')
  ];
  const out = execFileSync('makensis', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const tail = out.split('\n').filter((l) => /Total size|Output:|Error|warning/i.test(l));
  tail.forEach((l) => log(l.trim()));
  return outFile;
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

(async () => {
  fs.mkdirSync(CACHE, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  // 1. Electron Windows 运行时
  const zipName = `electron-v${electronVersion}-win32-x64.zip`;
  const zipPath = path.join(CACHE, zipName);
  let cacheValid = fs.existsSync(zipPath);
  if (cacheValid) {
    try { execFileSync('unzip', ['-tq', zipPath], { stdio: 'ignore' }); }
    catch { cacheValid = false; rmrf(zipPath); }
  }
  if (!cacheValid) {
    const url = `https://github.com/electron/electron/releases/download/v${electronVersion}/${zipName}`;
    log('下载 Electron 运行时', url);
    await download(url, zipPath);
  } else {
    log('使用缓存的 Electron 运行时', zipName);
  }

  // 2. 解包
  rmrf(UNPACKED);
  fs.mkdirSync(UNPACKED, { recursive: true });
  execFileSync('unzip', ['-q', zipPath, '-d', UNPACKED]);
  log('Electron 已解包');

  // 3. 整理应用
  const exePath = path.join(UNPACKED, 'CloudTranslate.exe');
  fs.renameSync(path.join(UNPACKED, 'electron.exe'), exePath);
  const defaultApp = path.join(UNPACKED, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp);
  copyApp();
  patchExe(exePath);
  log('应用文件已组装');

  // 4. 安装包
  const setup = buildNsis();
  log('安装包:', setup, `${(fs.statSync(setup).size / 1048576).toFixed(1)} MB`);

  const manifest = {
    app: pkg.productName,
    version: VERSION,
    electron: electronVersion,
    builtAt: new Date().toISOString(),
    files: [setup].map((f) => ({
      name: path.basename(f),
      sizeMB: +(fs.statSync(f).size / 1048576).toFixed(1),
      sha256: sha256(f)
    }))
  };
  fs.writeFileSync(path.join(DIST, 'build-manifest.json'), JSON.stringify(manifest, null, 2));
  log('完成');
})().catch((err) => {
  console.error('[build] 失败:', err.message);
  process.exit(1);
});
