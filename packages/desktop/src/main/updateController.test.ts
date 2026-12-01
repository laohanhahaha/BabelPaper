import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { UpdateController } from './updateController';

function setup(configured = true) {
  const driver = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn(async () => {}), downloadUpdate: vi.fn(async () => {}), quitAndInstall: vi.fn(),
  });
  const notify = vi.fn();
  const controller = new UpdateController(driver, '0.1.0', configured, notify);
  return { driver, controller, notify };
}
describe('manual updates', () => {
  it('does not contact a service without a configured release feed', async () => {
    const { controller, driver } = setup(false);
    expect((await controller.check()).phase).toBe('disabled');
    await controller.download(); controller.install();
    expect(driver.checkForUpdates).not.toHaveBeenCalled();
    expect(driver.downloadUpdate).not.toHaveBeenCalled();
    expect(driver.quitAndInstall).not.toHaveBeenCalled();
  });
  it('requires separate actions to check, download and install', async () => {
    const { controller, driver } = setup();
    driver.checkForUpdates.mockImplementation(async () => { driver.emit('update-available', { version: '0.2.0' }); });
    driver.downloadUpdate.mockImplementation(async () => {
      driver.emit('download-progress', { percent: 35 });
      expect(controller.status.percent).toBe(35);
      driver.emit('update-downloaded', { version: '0.2.0' });
    });
    expect((await controller.check()).phase).toBe('available');
    expect(driver.downloadUpdate).not.toHaveBeenCalled(); controller.install();
    expect(driver.quitAndInstall).not.toHaveBeenCalled();
    expect((await controller.download()).phase).toBe('downloaded');
    expect(driver.quitAndInstall).not.toHaveBeenCalled(); controller.install();
    expect(driver.quitAndInstall).toHaveBeenCalledWith(false, true);
  });
  it('deduplicates an in-flight check and recovers from download failure', async () => {
    const { controller, driver } = setup();
    let finish!: () => void;
    driver.checkForUpdates.mockImplementation(() => new Promise<void>((r) => { finish = r; }));
    const checking = controller.check(); await controller.check();
    expect(driver.checkForUpdates).toHaveBeenCalledTimes(1);
    driver.emit('update-available', { version: '0.2.0' }); finish(); await checking;
    driver.downloadUpdate.mockRejectedValue(new Error('checksum mismatch'));
    expect((await controller.download()).phase).toBe('error');
    controller.install(); expect(driver.quitAndInstall).not.toHaveBeenCalled();
    driver.checkForUpdates.mockImplementation(async () => { driver.emit('update-not-available'); });
    expect((await controller.check()).phase).toBe('current');
  });
});
