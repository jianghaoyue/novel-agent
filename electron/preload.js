'use strict';
/**
 * NovelAgent 安全桥接 — 精简版
 *
 * 只保留小说写作系统所需的最小 IPC 接口：
 *   - fanboxFs:    文件监听（Fanbox 核心能力，agent 改文件 → UI 自动刷新）
 *   - fanboxClipboard: 图片/文件复制
 *   - fanboxWin:    窗口管理
 *   - fanboxEnv:    环境信息
 *
 * 已移除的 Fanbox 接口（不再需要）:
 *   - fanboxPty:    终端 (node-pty)
 *   - fanboxShot:   截图直通车
 *   - fanboxDrop:   拖拽落盘
 *   - fanboxUpdate: 更新检测
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// ✅ 保留：文件监听（核心！）
contextBridge.exposeInMainWorld('fanboxFs', {
  watch: (dir) => ipcRenderer.invoke('fs:watch', { dir }),
  watchSet: (dirs) => ipcRenderer.invoke('fs:watch-set', { dirs }),
  onChanged: (cb) => {
    const h = (e, m) => cb(m);
    ipcRenderer.on('fs:changed', h);
    return () => ipcRenderer.removeListener('fs:changed', h);
  },
});

// ✅ 新增：本地文件夹选择（用于导入已有小说项目）
contextBridge.exposeInMainWorld('fanboxDialog', {
  selectFolder: (opts) => ipcRenderer.invoke('dialog:select-folder', opts || {}),
});

// ✅ 保留：剪贴板
contextBridge.exposeInMainWorld('fanboxClipboard', {
  copyImage: (path) => ipcRenderer.invoke('clip:image', { path }),
  copyFile: (path) => ipcRenderer.invoke('clip:file', { path }),
});

// ✅ 保留：窗口管理
contextBridge.exposeInMainWorld('fanboxWin', {
  focus: () => ipcRenderer.invoke('win:focus'),
});

// ✅ 保留：环境检测
contextBridge.exposeInMainWorld('fanboxEnv', {
  isDesktopApp: true,
  platform: process.platform,
});
