import * as miio from 'node-miio';
import { isCleaningState, isVacuum, type ErrorChangedEvent, type StateChangedEvent, type VacuumDevice } from 'node-miio';
import { BehaviorSubject, distinct, exhaustMap, filter, Subject, type Subscription, takeUntil, timer } from 'rxjs';

import type { ModelLogger } from '../utils/logger.ts';

export interface DeviceManagerConfig {
  ip?: string;
  token?: string;
  /** The device ID in the Xiaomi account: its IP and token are read from there (needs the `cloud` option) */
  did?: string;
}

/** Where the robot is, and how to talk to it */
export interface DeviceLocation {
  ip: string;
  token: string;
}

/**
 * Looks for the robot again (in the Xiaomi Cloud), e.g. when its IP changed.
 *
 * @param current Where the robot was
 * @returns Where it is now, or `undefined` if unknown
 */
export type DeviceLocator = (current: DeviceLocation) => Promise<DeviceLocation | undefined>;

/**
 * How to reach the robot through the Xiaomi Cloud when it doesn't answer over UDP (e.g. routers that drop UDP between
 * networks).
 *
 * @param current Where the robot is
 * @returns The robot in the Xiaomi account, or `undefined` if unknown
 */
export type CloudFallbackProvider = (current: DeviceLocation) => Promise<miio.CloudFallbackOptions | undefined>;

export type { StateChangedEvent };

const GET_STATE_INTERVAL_MS = 10000; // 10s
const RECONNECT_INTERVAL_MS = 10000; // 10s
/** Poll less often through the Xiaomi Cloud: it's slower, and Xiaomi may rate-limit it */
const CLOUD_GET_STATE_INTERVAL_MS = 30000; // 30s
/** Consecutive failed state requests before looking for the robot again (~1.5 minutes) */
const FAILED_POLLS_BEFORE_LOCATING = 9;
/** Don't ask the Xiaomi Cloud more often than this (e.g. while the robot is unplugged) */
const LOCATE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

export class DeviceManager {
  private readonly internalDevice$ = new BehaviorSubject<VacuumDevice | undefined>(undefined);

  private ip: string;
  private token: string;
  private failedPolls = 0;
  private lastLocatedAt = 0;
  private polling?: Subscription;
  /** How the robot was reached on the last poll (with the Xiaomi Cloud fallback) */
  private transport?: 'local' | 'cloud';
  private lastPollAt = 0;

  private readonly internalErrorChanged$ = new Subject<ErrorChangedEvent>();
  private readonly internalStateChanged$ = new Subject<StateChangedEvent>();
  private readonly stop$ = new Subject<void>();
  public readonly errorChanged$ = this.internalErrorChanged$.pipe(distinct());
  public readonly stateChanged$ = this.internalStateChanged$.asObservable();
  public readonly deviceConnected$ = this.internalDevice$.pipe(filter(Boolean));

  private connectingPromise: Promise<void> | null = null;
  private connectRetry = setTimeout(() => void 0, 100); // Noop timeout only to initialise the property
  constructor(
    private readonly log: ModelLogger,
    config: DeviceManagerConfig,
    /** Finds the robot again when it stops answering (with the `cloud` option) */
    private readonly locate?: DeviceLocator,
    /** Goes through the Xiaomi Cloud when the robot doesn't answer locally (with the `cloud` option) */
    private readonly cloudFallback?: CloudFallbackProvider,
  ) {
    if (!config.ip) {
      throw new Error('You must provide an ip address of the vacuum cleaner (or its `did`, with the `cloud` option).');
    }
    this.ip = config.ip;

    if (!config.token) {
      throw new Error('You must provide a token of the vacuum cleaner (or enable the `cloud` option, to get it from your Xiaomi account).');
    }
    this.token = config.token;

    this.connect().catch(() => {
      // Do nothing in the catch because this function already logs the error internally and retries after 2 minutes.
    });
  }

  public get model() {
    return this.internalDevice$.value?.miioModel || 'unknown model';
  }

  public get state() {
    return this.property('state') as string;
  }

  public get isCleaning() {
    return isCleaningState(this.state);
  }

  public get isPaused() {
    return this.state === 'paused';
  }

  public get device() {
    if (!this.internalDevice$.value) {
      throw new Error('Not connected yet');
    }
    return this.internalDevice$.value;
  }

  public property<T>(propertyName: string) {
    return this.device.property<T>(propertyName);
  }

  public async ensureDevice(callingMethod: string) {
    const device = this.internalDevice$.value;
    if (device?.connected) {
      this.log.debug(`DEB ensureDevice | ${this.model} | The socket is still on. Reusing it.`);
      return;
    }
    if (!device) {
      this.log.error(`${callingMethod} | No vacuum cleaner is discovered yet.`);
    }
    this.log.info(`INF ensureDevice | ${this.model} | The socket was destroyed or not initialised, initialising the device`);
    await this.connect();
  }

  public stop() {
    this.internalStateChanged$.complete();
    this.internalErrorChanged$.complete();
    this.stop$.next();
    this.stop$.complete();
    this.internalDevice$.value?.destroy();
    this.internalDevice$.complete();
  }

  private async connect() {
    if (this.connectingPromise === null) {
      // if already trying to connect, don't trigger yet another one
      this.connectingPromise = this.initializeDevice().catch(async (error) => {
        // Maybe it's somewhere else now (new IP), or it has a new token (its Wi-Fi was reset)
        const moved = await this.relocate();
        this.log.error(`ERR connect | miio.device, next try ${moved ? 'now, at its new location' : 'in 10 seconds'} | ${error}`);
        clearTimeout(this.connectRetry);
        // Using setTimeout instead of holding the promise. This way we'll keep retrying but not holding the other actions
        // oxlint-disable-next-line promise/no-nesting
        this.connectRetry = setTimeout(() => this.connect().catch(() => {}), moved ? 0 : RECONNECT_INTERVAL_MS);
        throw error;
      });
    }
    try {
      await this.connectingPromise;
      clearTimeout(this.connectRetry);
    } finally {
      this.connectingPromise = null;
    }
  }

  /**
   * Asks where the robot is now (at most every 10 minutes).
   *
   * @returns {Promise<boolean>} Whether its IP or token changed
   */
  private async relocate(): Promise<boolean> {
    if (!this.locate || Date.now() - this.lastLocatedAt < LOCATE_INTERVAL_MS) return false;
    this.lastLocatedAt = Date.now();
    let found: DeviceLocation | undefined;
    try {
      found = await this.locate({ ip: this.ip, token: this.token });
    } catch (error) {
      this.log.debug(`DEB relocate | Failed to locate the robot: ${error}`);
      return false;
    }
    if (!found || (found.ip === this.ip && found.token === this.token)) return false;
    if (found.ip !== this.ip) this.log.info(`INF relocate | The robot's IP changed from ${this.ip} to ${found.ip}`);
    if (found.token !== this.token) this.log.info('INF relocate | The robot has a new token');
    this.ip = found.ip;
    this.token = found.token;
    return true;
  }

  /**
   * The robot doesn't answer anymore: if it's somewhere else now, connect to it there.
   */
  private async reconnectIfMoved() {
    this.failedPolls += 1;
    if (this.failedPolls < FAILED_POLLS_BEFORE_LOCATING) return;
    this.failedPolls = 0;
    if (!(await this.relocate())) return;
    this.internalDevice$.value?.destroy();
    await this.connect().catch(() => {
      // Already logged, and retried later
    });
  }

  private async initializeDevice() {
    this.log.debug('DEB getDevice | Discovering vacuum cleaner');

    // node-miio's debug messages go to the plugin's logger (shown with the `debug` option)
    const miioLogger = { debug: (msg: string) => this.log.debug(msg) };
    // Messages not tied to a device (network, MIoT specs…).
    // With several vacuums, the last one to connect wins: it's only used for debugging.
    miio.configureLogging({ logger: miioLogger });
    const cloud = await this.cloudFallback?.({ ip: this.ip, token: this.token }).catch((error) => {
      this.log.debug(`DEB getDevice | The Xiaomi Cloud fallback isn't available: ${error}`);
      return undefined;
    });
    const device = await miio.device({ address: this.ip, token: this.token, logger: miioLogger, ...(cloud && { cloud }) });

    if (isVacuum(device)) {
      this.internalDevice$.next(device);

      this.log.setModel(this.model);

      this.log.info(`STA getDevice | Connected to: ${this.ip}`);
      this.transport = undefined;
      this.reportTransport();
      this.log.info(`STA getDevice | Model: ${this.model}`);
      this.log.info(`STA getDevice | State: ${this.property('state')}`);
      this.log.info(`STA getDevice | FanSpeed: ${this.property('fanSpeed')}`);
      this.log.info(`STA getDevice | BatteryLevel: ${this.property('batteryLevel')}`);

      this.device.on('errorChanged', (error: ErrorChangedEvent) => this.internalErrorChanged$.next(error));
      this.device.on('stateChanged', (state: StateChangedEvent) => this.internalStateChanged$.next(state));

      // Refresh the state every 10s so miio maintains a fresh connection (or recovers connection if lost)
      // (only one polling loop, also after reconnecting)
      this.polling?.unsubscribe();
      this.polling = timer(0, GET_STATE_INTERVAL_MS)
        .pipe(
          takeUntil(this.stop$),
          exhaustMap(() => this.getState()),
        )
        .subscribe();
    } else {
      const model = device?.miioModel;
      this.log.error(
        `Device "${model}" is not registered as a vacuum cleaner! If you think it should be, please open an issue at https://github.com/afharo/matterbridge-xiaomi-roborock/issues/new and provide this line.`,
      );
      this.log.debug(device);
      device?.destroy();
    }
  }

  /**
   * Logs when the robot starts or stops going through the Xiaomi Cloud (it doesn't answer over UDP).
   */
  private reportTransport() {
    const transport = miio.cloudFallbackApiOf(this.internalDevice$.value)?.transport;
    if (!transport || transport === this.transport) return;
    const previous = this.transport;
    this.transport = transport;
    if (transport === 'cloud') {
      this.log.warn(
        "WAR transport | The robot doesn't answer on the local network (UDP port 54321): using the Xiaomi Cloud. " +
          'Commands are slower and need the internet. Check that your router lets UDP through between Matterbridge and the robot (e.g. guest networks or VLANs).',
      );
    } else if (previous) {
      this.log.info('INF transport | The robot answers on the local network again.');
    }
  }

  private async getState() {
    if (this.transport === 'cloud' && Date.now() - this.lastPollAt < CLOUD_GET_STATE_INTERVAL_MS) return;
    this.lastPollAt = Date.now();
    try {
      this.log.debug(`DEB getState | ${this.model} | Polling...`);
      await this.ensureDevice('getState');
      await this.device.poll();
      const state = await this.device.state();
      this.failedPolls = 0;
      this.reportTransport();
      this.log.debug(`DEB getState | ${this.model} | State ${JSON.stringify(state)} | Props ${JSON.stringify(this.device.properties)}`);

      Object.entries(state).forEach(([key, value]) => {
        if (key === 'error') {
          this.internalErrorChanged$.next(value as ErrorChangedEvent);
        } else {
          this.internalStateChanged$.next({ key, value });
        }
      });

      Object.entries(this.device.properties).forEach(([key, value]) => this.internalStateChanged$.next({ key, value }));
    } catch (err) {
      this.log.error(`getState | ${err}`, err);
      await this.reconnectIfMoved();
    }
  }
}
