'use strict';
/**
 * NovelAgent — Electron 主进程（精简版）
 *
 * 只保留小说写作系统所需的最小功能：
 *   - 窗口管理 + 尺寸记忆
 *   - 文件监听 (fs:changed) — Fanbox 核心能力
 *   - 剪贴板操作
 *   - Python FastAPI 后端启动
 *
 * 已移除的 Fanbox 功能：
 *   - 终端 (node-pty) ~85 行 IPC handlers + 进程管理
 *   - 截图直通车 startShotWatch (~32 行)
 *   - 更新检测 checkUpdate (~70 行)
 *   - 拖拽落盘 drop:save
 */
const { app, BrowserWindow, ipcMain, shell, nativeImage, Menu, clipboard, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');

// ── 启动 Node 静态服务 ──
process.env.FANBOX_NO_OPEN = '1';
const PORT = Number(process.env.FANBOX_PORT) || 4567;
require('../server.js');

// ── Python 后端 ──
let pythonServer = null;
function startPythonServer() {
  const { spawn } = require('child_process');
  const dir = path.join(__dirname, '..');
  const py = process.platform === 'win32' ? 'python' : 'python3';
  pythonServer = spawn(py, ['server.py'], { cwd: dir, stdio: 'pipe' });
  pythonServer.stderr.on('data', (d) => console.error('[novel-py]', d.toString().trim()));
  pythonServer.on('error', (e) => console.error('[novel-py] spawn error:', e.message));
  console.log('[novel-py] Python backend starting on port 8000...');
}

let win = null;

// ── 窗口尺寸/位置记忆 ──
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadBounds() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); }
  catch { return { width: 1400, height: 880 }; }
}
function saveBounds() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try { fs.writeFileSync(stateFile(), JSON.stringify(win.getBounds())); }
  catch { /* */ }
}

function createWindow() {
  const b = loadBounds();
  win = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    minWidth: 1024, minHeight: 640,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#0d1117', // 与新 UI 主题一致
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let bt = null;
  const remember = () => { clearTimeout(bt); bt = setTimeout(saveBounds, 400); };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('close', saveBounds);

  const load = () => win.loadURL(`http://localhost:${PORT}`).catch(() => setTimeout(load, 150));
  setTimeout(load, 250);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) { shell.openExternal(url); return { action: 'deny' }; }
    return { action: 'allow' };
  });
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) {
    try { app.dock.setIcon(nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png'))); }
    catch { /* */ }
  }
  app.setName('NovelAgent — AI 小说写作系统');
  buildMenu();
  createWindow();
  startPythonServer();
});

app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on('window-all-closed', () => {
  if (pythonServer) { try { pythonServer.kill(); } catch { /* */ } pythonServer = null; }
  if (process.platform !== 'darwin') app.quit();
});

// ── 菜单 ──
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const M = (zh, en) =>
    String(app.getLocale() || '').toLowerCase().startsWith('zh') ? zh : en;
  const template = [
    ...(isMac ? [{ label: 'NovelAgent', submenu: [
      { role: 'about', label: M('关于', 'About') },
      { type: 'separator' },
      { role: 'hide', label: M('隐藏', 'Hide') }, { role: 'hideOthers' },
      { type: 'separator' },
      { role: 'quit', label: M('退出', 'Quit') },
    ] }] : []),
    { label: M('文件', 'File'), submenu: [isMac ? { role: 'close' } : { role: 'quit' }] },
    { label: M('编辑', 'Edit'), submenu: [
      { role: 'undo', label: M('撤销', 'Undo') }, { role: 'redo', label: M('重做', 'Redo') }, { type: 'separator' },
      { role: 'cut', label: M('剪切', 'Cut') }, { role: 'copy', label: M('复制', 'Copy') }, { role: 'paste', label: M('粘贴', 'Paste') },
      { role: 'selectAll', label: M('全选', 'Select All') },
    ]},
    { label: M('视图', 'View'), submenu: [
      { role: 'reload', label: M('重新加载', 'Reload') },
      { role: 'toggleDevTools', label: M('开发者工具', 'DevTools') },
      { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: M('全屏', 'Full Screen') },
    ]},
    { role: 'window', label: M('窗口', 'Window'), submenu: [{ role: 'minimize' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── 窗口聚焦 IPC ──
ipcMain.handle('win:focus', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
});

// ── 本地文件夹选择 IPC ──
ipcMain.handle('dialog:select-folder', async (_e, opts) => {
  if (!win || win.isDestroyed()) return { canceled: true };
  const result = await dialog.showOpenDialog(win, {
    title: opts.title || '选择小说项目文件夹',
    properties: ['openDirectory', 'showHiddenFiles'],
    buttonLabel: opts.buttonLabel || '选择此文件夹',
  });
  return result;
});

// ── 剪贴板 IPC ──
ipcMain.handle('clip:image', (_e, { path: p }) => {
  try {
    const img = nativeImage.createFromPath(p);
    if (img.isEmpty()) return { ok: false, error: '不是可读图片' };
    clipboard.writeImage(img);
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('clip:file', (_e, { path: p }) => new Promise((resolve) => {
  const { execFile } = require('child_process');
  execFile('osascript', ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', p],
    (err) => resolve({ ok: !err, error: err && err.message }));
}));

// ── 文件监听 IPC（Fanbox 核心能力）───
const watchers = new Map();

function startWatch(dir) {
  if (watchers.has(dir) || !dir || !fs.existsSync(dir)) return;
  try {
    const recursive = process.platform !== 'linux';
    const w = fs.watch(dir, { persistent: false, recursive }, (evt, filename) => {
      if (!win || win.isDestroyed()) return;
      const name = filename ? filename.toString() : null;
      if (name) {
        try {
          const st = fs.statSync(path.join(dir, name));
          const now = Date.now();
          if (now - st.mtimeMs > 3000 && now - st.ctimeMs > 3000) return;
        } catch { /* deleted */ }
      }
      win.webContents.send('fs:changed', { dir, filename: name });
    });
    watchers.set(dir, w);
  } catch { /* no permission */ }
}

ipcMain.handle('fs:watch-set', (_e, { dirs }) => {
  const want = new Set((dirs || []).filter(Boolean));
  for (const [dir, w] of watchers) { if (!want.has(dir)) { try { w.close(); } catch { /* */ } watchers.delete(dir); } }
  for (const dir of want) startWatch(dir);
  return { ok: true, count: watchers.size };
});

ipcMain.handle('fs:watch', (_e, { dir }) => {
  for (const [d, w] of watchers) { if (d !== dir) { try { w.close(); } catch { /* */ } watchers.delete(d); } }
  startWatch(dir);
  return { ok: true };
});
