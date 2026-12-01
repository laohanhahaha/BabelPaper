import { app, BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { autoUpdater } from 'electron-updater';
import { UpdateController } from './updateController';

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
autoUpdater.allowDowngrade = false;
autoUpdater.disableWebInstaller = true;
autoUpdater.logger = null;

export const updates = new UpdateController(autoUpdater, app.getVersion(),
  app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
  (status) => { for (const win of BrowserWindow.getAllWindows()) win.webContents.send('update:status', status); });
