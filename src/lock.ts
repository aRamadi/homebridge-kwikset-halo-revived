import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import * as constants from './const';
import { KwiksetHaloPlatform } from './platform';
import { DeviceUpdate } from './subscription';

/** One Kwikset lock, with its battery. */
export class KwiksetHaloAccessory {
  private readonly service: Service;
  private readonly batteryService: Service;

  private current: CharacteristicValue;
  private target: CharacteristicValue;
  /** When Kwikset last told us the state of this lock. */
  private lastSeen = 0;
  private pollFailed = false;
  /** The state a command asked for, until the lock reports that it is there. */
  private pending?: CharacteristicValue;
  private pendingTimers: NodeJS.Timeout[] = [];
  private pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly platform: KwiksetHaloPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    const { Service, Characteristic } = platform;
    this.current = Characteristic.LockCurrentState.UNKNOWN;
    this.target = Characteristic.LockTargetState.SECURED;

    const info = accessory.getService(Service.AccessoryInformation)!;
    info.setCharacteristic(Characteristic.Manufacturer, 'Kwikset');
    if (this.device.modelnumber) {
      info.setCharacteristic(Characteristic.Model, String(this.device.modelnumber));
    }

    this.service =
      accessory.getService(Service.LockMechanism) || accessory.addService(Service.LockMechanism);
    this.service.setCharacteristic(Characteristic.Name, this.name);
    this.service
      .getCharacteristic(Characteristic.LockCurrentState)
      .onGet(() => this.whenReachable(() => this.current));
    this.service
      .getCharacteristic(Characteristic.LockTargetState)
      .onGet(() => this.whenReachable(() => this.target))
      .onSet((value) => this.setTarget(value));

    this.batteryService = accessory.getService(Service.Battery) || accessory.addService(Service.Battery);
  }

  private get device() {
    return this.accessory.context.device;
  }

  private get name() {
    return String(this.device.devicename || 'Lock');
  }

  /** Start following the lock. Only call this after signing in. */
  start() {
    this.stop();
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), constants.POLL_INTERVAL);
  }

  stop() {
    clearInterval(this.pollTimer);
    this.clearPending();
  }

  async poll() {
    try {
      const response = await this.platform.client!.request(
        `prod_v1/devices_v2/${encodeURIComponent(this.device.deviceid)}`,
      );
      const lock = response?.data?.[0];
      if (!lock) {
        throw new Error('Kwikset sent no information about this lock');
      }
      this.platform.log.debug(this.name, lock.doorstatus);
      this.updateLockStatus(lock.doorstatus);
      this.updateBattery(lock.batterypercentage);
      if (lock.serialnumber) {
        this.accessory
          .getService(this.platform.Service.AccessoryInformation)!
          .updateCharacteristic(this.platform.Characteristic.SerialNumber, String(lock.serialnumber));
      }
      if (this.pollFailed) {
        this.pollFailed = false;
        this.platform.log.info(`${this.name} can be reached again`);
      }
    } catch (err) {
      const text = `Failed to poll status for ${this.name}: ${(err as Error)?.message ?? err}`;
      // once per outage, not every 30 seconds
      if (this.pollFailed) {
        this.platform.log.debug(text);
      } else {
        this.platform.log.warn(text);
      }
      this.pollFailed = true;
    }
  }

  /** Apply an update pushed by Kwikset's real-time feed. */
  handlePushUpdate(update: DeviceUpdate) {
    if (update.devicestatus) {
      this.platform.log.debug(`${this.name} real-time update: ${update.devicestatus}`);
      this.updateLockStatus(update.devicestatus);
    }
    this.updateBattery(update.batterypercentage);
  }

  /** Show "No Response" instead of an old state when we have not heard from Kwikset for a while. */
  private whenReachable<T>(value: () => T): T {
    if (Date.now() - this.lastSeen > constants.UNREACHABLE_AFTER) {
      throw this.communicationError();
    }
    return value();
  }

  private communicationError() {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private updateLockStatus(status: unknown) {
    const { LockCurrentState, LockTargetState } = this.platform.Characteristic;
    switch (status) {
      case 'Locked':
        this.current = LockCurrentState.SECURED;
        break;
      case 'Unlocked':
        this.current = LockCurrentState.UNSECURED;
        break;
      case 'Jammed':
        this.current = LockCurrentState.JAMMED;
        break;
      default:
        this.current = LockCurrentState.UNKNOWN;
    }
    this.lastSeen = Date.now();

    if (this.current === this.pending || this.current === LockCurrentState.JAMMED) {
      this.clearPending();
    }
    // Without a command under way, the lock was used by hand or in the Kwikset app: the target follows it.
    if (
      this.pending === undefined &&
      (this.current === LockCurrentState.SECURED || this.current === LockCurrentState.UNSECURED)
    ) {
      this.target = this.current;
      this.service.updateCharacteristic(LockTargetState, this.target);
    }
    this.service.updateCharacteristic(LockCurrentState, this.current);
  }

  private updateBattery(value: unknown) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return;
    }
    const level = Math.min(100, Math.max(0, Math.round(value)));
    const { BatteryLevel, StatusLowBattery } = this.platform.Characteristic;
    this.batteryService.updateCharacteristic(BatteryLevel, level);
    this.batteryService.updateCharacteristic(
      StatusLowBattery,
      level <= constants.LOW_BATTERY_LEVEL
        ? StatusLowBattery.BATTERY_LEVEL_LOW
        : StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
  }

  /**
   * Lock or unlock. The state in HomeKit only changes when the lock reports that it moved,
   * so the Home app never says "Locked" because of the command alone.
   */
  private async setTarget(value: CharacteristicValue) {
    const lock = value === this.platform.Characteristic.LockTargetState.SECURED;
    const action = lock ? 'lock' : 'unlock';

    this.clearPending();
    this.pending = value;
    this.target = value;
    try {
      if (!this.platform.client?.getIdToken()) {
        throw new Error('not signed in to Kwikset yet');
      }
      await this.platform.client.request(
        `prod_v1/devices/${encodeURIComponent(this.device.deviceid)}/status`,
        'PATCH',
        { action, source: JSON.stringify({ name: 'Homebridge', device: 'Homebridge' }) },
        constants.COMMAND_TIMEOUT,
      );
    } catch (err) {
      this.platform.log.warn(`Failed to ${action} ${this.name}: ${(err as Error)?.message ?? err}`);
      if (this.pending === value) {
        this.giveUp();
      }
      throw this.communicationError();
    }

    // Normally the real-time feed confirms it. These are for when it is off or down.
    if (this.pending === value) {
      this.pendingTimers = [
        ...constants.CONFIRM_POLLS.map((delay) => setTimeout(() => this.poll(), delay)),
        setTimeout(() => {
          this.platform.log.warn(`${this.name} did not report that it is ${action}ed`);
          this.giveUp();
        }, constants.CONFIRM_TIMEOUT),
      ];
    }
  }

  /** The command did not work: go back to the real state, so the Home app doesn't show "Locking…" forever. */
  private giveUp() {
    const { LockCurrentState, LockTargetState } = this.platform.Characteristic;
    this.clearPending();
    if (this.current === LockCurrentState.SECURED || this.current === LockCurrentState.UNSECURED) {
      this.target = this.current;
      this.service.updateCharacteristic(LockTargetState, this.target);
    }
  }

  private clearPending() {
    this.pending = undefined;
    this.pendingTimers.forEach((timer) => clearTimeout(timer));
    this.pendingTimers = [];
  }
}
