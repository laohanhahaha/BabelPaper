import type { UpdateStatus } from '../shared/ipc';

interface UpdateInfo { version: string }
interface UpdateProgress { percent: number }
export interface UpdateDriver {
  on(event: string, listener: (...args: any[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}

/** Only user actions check, download and install; quitting never installs silently. */
export class UpdateController {
  private state: UpdateStatus;
  private busy = false;
  constructor(private driver: UpdateDriver, version: string, configured: boolean,
    private notify: (status: UpdateStatus) => void) {
    this.state = { phase: configured ? 'idle' : 'disabled', currentVersion: version };
    driver.on('update-available', (info: UpdateInfo) => this.set({ phase: 'available', version: info.version }));
    driver.on('update-not-available', () => this.set({ phase: 'current' }));
    driver.on('download-progress', (progress: UpdateProgress) => this.set({ phase: 'downloading', percent: Math.max(0, Math.min(100, progress.percent)) }));
    driver.on('update-downloaded', (info: UpdateInfo) => this.set({ phase: 'downloaded', version: info.version, percent: 100 }));
    driver.on('error', () => this.fail());
  }
  get status(): UpdateStatus { return { ...this.state }; }
  private set(patch: Partial<UpdateStatus>) {
    this.state = { ...this.state, message: undefined, ...patch };
    this.notify(this.status);
  }
  private fail() { this.set({ phase: 'error', message: '更新失败，请稍后重试或使用新版安装包。' }); }
  async check(): Promise<UpdateStatus> {
    if (this.busy || this.state.phase === 'disabled' || this.state.phase === 'downloaded') return this.status;
    this.busy = true; this.set({ phase: 'checking', version: undefined, percent: undefined });
    try { await this.driver.checkForUpdates(); } catch { this.fail(); }
    finally { this.busy = false; }
    return this.status;
  }
  async download(): Promise<UpdateStatus> {
    if (this.busy || this.state.phase !== 'available') return this.status;
    this.busy = true; this.set({ phase: 'downloading', percent: 0 });
    try { await this.driver.downloadUpdate(); } catch { this.fail(); }
    finally { this.busy = false; }
    return this.status;
  }
  install(): void {
    if (this.state.phase === 'downloaded' && !this.busy) this.driver.quitAndInstall(false, true);
  }
}
