import path from 'path';
import {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import * as constants from './const';
import { ConfigurationError, KwiksetClient } from './kwikset';
import { KwiksetHaloAccessory } from './lock';
import { KwiksetSubscription } from './subscription';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export class KwiksetHaloPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  public client?: KwiksetClient;

  // lock handlers by Kwikset device id
  private readonly locks = new Map<string, KwiksetHaloAccessory>();
  private subscription?: KwiksetSubscription;
  private retryTimer?: NodeJS.Timeout;
  private retryDelay = constants.MIN_RETRY_DELAY;
  private stopped = false;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.api.on('didFinishLaunching', () => this.launch());
    this.api.on('shutdown', () => this.stop());
  }

  /** Homebridge calls this for each accessory it kept from the last time. */
  configureAccessory(accessory: PlatformAccessory) {
    this.accessories.push(accessory);
  }

  private launch() {
    // Known locks show "No Response" until we are signed in, not a state from before the restart.
    for (const accessory of this.accessories) {
      const id = accessory.context.device?.deviceid;
      if (id) {
        this.locks.set(id, new KwiksetHaloAccessory(this, accessory));
      }
    }

    const email = text(this.config.email);
    const password = typeof this.config.password === 'string' ? this.config.password : '';
    const mfaPort = Number(this.config.mfaPort ?? constants.DEFAULT_MFA_PORT);
    const problems = [
      !email && 'your Kwikset email is missing',
      !password && 'your Kwikset password is missing',
      !text(this.config.homeName) && 'the home name is missing',
      !(Number.isInteger(mfaPort) && mfaPort >= 1024 && mfaPort <= 65535) &&
        'the MFA port must be between 1024 and 65535',
    ].filter(Boolean);
    if (problems.length > 0) {
      this.log.error(`Check the plugin settings: ${problems.join(', ')}`);
      return;
    }

    this.client = new KwiksetClient(this.log, {
      email,
      password,
      mfaPort,
      // Same file name as the original plugin, so switching over keeps the saved login.
      savePath: path.join(this.api.user.storagePath(), 'homebridge-kwikset-halo.json'),
    });
    this.connect(email);
  }

  private stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.subscription?.stop();
    this.client?.stop();
    this.locks.forEach((lock) => lock.stop());
  }

  /** Sign in and find the locks. Tries again later if, for example, the internet is down. */
  private async connect(email: string) {
    try {
      if (!this.client!.getIdToken()) {
        await this.client!.login();
      }
      if (this.stopped) {
        return;
      }
      await this.discoverDevices();
      if (this.stopped) {
        return;
      }
      this.startRealtimeUpdates(email);
    } catch (err) {
      if (this.stopped) {
        return;
      }
      const message = (err as Error)?.message ?? err;
      if (err instanceof ConfigurationError) {
        this.log.error(`${message} Restart Homebridge after you fix this.`);
        return;
      }
      this.log.warn(`Could not connect to Kwikset, trying again in ${this.retryDelay / 1000} seconds: ${message}`);
      this.retryTimer = setTimeout(() => this.connect(email), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, constants.MAX_RETRY_DELAY);
    }
  }

  private async discoverDevices() {
    const homes = (await this.client!.request('prod_v1/users/me/homes?top=200'))?.data;
    if (!Array.isArray(homes) || homes.length === 0) {
      throw new Error('Kwikset sent no homes for this account');
    }
    const homeName = text(this.config.homeName);
    const home = homes.find((home) => text(home?.homename) === homeName);
    if (!home) {
      const names = homes.map((home) => `"${home?.homename}"`).join(', ');
      throw new ConfigurationError(`Could not find the home "${homeName}". Your account has: ${names}.`);
    }

    const devices = (await this.client!.request(`prod_v1/homes/${encodeURIComponent(home.homeid)}/devices`))?.data;
    if (!Array.isArray(devices)) {
      throw new Error('Kwikset sent no list of locks');
    }
    const found = devices.filter((device) => device?.deviceid);
    if (this.stopped) {
      return;
    }

    for (const device of found) {
      const uuid = this.api.hap.uuid.generate(device.deviceid);
      const existing = this.accessories.find((accessory) => accessory.UUID === uuid);
      const accessory = existing ?? new this.api.platformAccessory(String(device.devicename || 'Lock'), uuid);
      accessory.context.device = device;

      let lock = this.locks.get(device.deviceid);
      if (!lock) {
        lock = new KwiksetHaloAccessory(this, accessory);
        this.locks.set(device.deviceid, lock);
      }
      if (existing) {
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info(`Found new ${device.modelnumber ?? 'Kwikset'} device: ${device.devicename}`);
        this.accessories.push(accessory);
        this.api.registerPlatformAccessories(constants.PLUGIN_NAME, constants.PLATFORM_NAME, [accessory]);
      }
      lock.start();

      if (typeof device.batterypercentage === 'number' && device.batterypercentage <= 10) {
        this.log.warn(`${device.devicename} has a low battery (${device.batterypercentage}%). Consider replacing.`);
      }
    }

    this.removeMissing(new Set(found.map((device) => this.api.hap.uuid.generate(device.deviceid))));
  }

  /** Remove locks that are gone from the Kwikset home. */
  private removeMissing(found: Set<string>) {
    const missing = this.accessories.filter((accessory) => !found.has(accessory.UUID));
    if (missing.length === 0) {
      return;
    }
    if (found.size === 0) {
      // An empty list is more likely a problem at Kwikset. Removing a lock would lose its room and automations.
      this.log.warn('Kwikset sent an empty list of locks, so the known locks are kept');
      missing.forEach((accessory) => this.locks.get(accessory.context.device?.deviceid)?.start());
      return;
    }
    for (const accessory of missing) {
      this.log.warn(`${accessory.displayName} is no longer in this Kwikset home, removing it`);
      const id = accessory.context.device?.deviceid;
      this.locks.get(id)?.stop();
      this.locks.delete(id);
      this.accessories.splice(this.accessories.indexOf(accessory), 1);
    }
    this.api.unregisterPlatformAccessories(constants.PLUGIN_NAME, constants.PLATFORM_NAME, missing);
  }

  /**
   * Subscribe to Kwikset's real-time device feed so manual and keypad
   * operations show up in HomeKit immediately. Polling keeps running as a fallback.
   */
  private startRealtimeUpdates(email: string) {
    if (this.config.realtimeUpdates === false) {
      this.log.info('Real-time lock updates disabled; using polling only');
      return;
    }
    this.subscription = new KwiksetSubscription(this.log, email, this.client!.getIdToken);
    this.subscription.on('update', (update) => {
      this.locks.get(update.deviceid)?.handlePushUpdate(update);
    });
    this.subscription.start();
  }
}
