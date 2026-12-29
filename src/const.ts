/**
 * This must match the name of your plugin as defined the package.json
 */
export const PLUGIN_NAME = 'homebridge-kwikset-halo-revived';

/**
 * This is the name of the platform that users will use to register the plugin in the Homebridge config.json
 */
export const PLATFORM_NAME = 'KwiksetHaloRevived';

export const COGNITO_USER_POOL_ID = 'us-east-1_6B3uo6uKN';
export const COGNITO_USER_POOL_CLIENT = '5eu1cdkjp1itd1fi7b91m6g79s';
export const COGNITO_AWS_REGION = 'us-east-1';

export const API_HOST = 'ynk95r1v52.execute-api.us-east-1.amazonaws.com';
export const API_USER_AGENT = 'KwiksetHaloHomebridge/0.0.1';

export const DEFAULT_MFA_PORT = 47279;

export const POLL_INTERVAL = 30 * 1000;
export const UNREACHABLE_AFTER = 2 * 60 * 1000;
export const REQUEST_TIMEOUT = 15 * 1000;
export const AUTH_TIMEOUT = 30 * 1000;
export const TOKEN_REFRESH_INTERVAL = 10 * 60 * 1000;
export const MIN_RETRY_DELAY = 30 * 1000;
export const MAX_RETRY_DELAY = 10 * 60 * 1000;

// HomeKit waits at most 9 seconds for a command
export const COMMAND_TIMEOUT = 8 * 1000;
// after a command, look at these times if the lock has moved, and give up at the last one
export const CONFIRM_POLLS = [4 * 1000, 10 * 1000, 20 * 1000];
export const CONFIRM_TIMEOUT = 30 * 1000;

export const LOW_BATTERY_LEVEL = 40;

// Real-time updates: Kwikset's AppSync API (the feed the Kwikset app uses)
export const APPSYNC_API_HOST = 'mnlxsdywfvhoxh627qfakupckm.appsync-api.us-east-1.amazonaws.com';
export const APPSYNC_REALTIME_HOST = 'mnlxsdywfvhoxh627qfakupckm.appsync-realtime-api.us-east-1.amazonaws.com';
export const REALTIME_MIN_RECONNECT_DELAY = 1000;
export const REALTIME_MAX_RECONNECT_DELAY = 60 * 1000;
export const REALTIME_DEFAULT_KA_TIMEOUT = 5 * 60 * 1000;
