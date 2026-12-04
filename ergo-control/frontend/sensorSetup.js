import AsyncStorage from '@react-native-async-storage/async-storage';
//import WifiManager from 'react-native-wifi-reborn';

const BASE = 'http://192.168.4.1';
export const HOTSPOT_IP = '192.168.50.1';
const SAVED_KEY = 'ErgoWear.Sensor2IP';

export function savedSensorIP() {
  return AsyncStorage.getItem(SAVED_KEY);
}

export function rememberSensorIP(host) {
  return AsyncStorage.setItem(SAVED_KEY, host);
}

export function isSensorIP(value) {
  return typeof value === 'string' && value !== '0.0.0.0' &&
    value.split('.').length === 4 &&
    value.split('.').every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

// Android routes the setup HTTP exchange over the currently joined Wi-Fi.
// The caller has already asked the user to join the sensor setup SSID.
async function onSetupWifi(action) {
  const WifiManager = require('react-native-wifi-reborn').default;

  try {
    await WifiManager.forceWifiUsageWithOptions(true, { noInternet: true });
    return await action();
  } finally {
    await WifiManager.forceWifiUsageWithOptions(false, { noInternet: true });
  }
}

async function request(path, fields, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const options = { signal: controller.signal };
    if (fields) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      options.body = Object.entries(fields).map(([key, value]) =>
        encodeURIComponent(key) + '=' + encodeURIComponent(value)
      ).join('&');
    }
    const response = await fetch(BASE + path, options);
    if (!response.ok) {
      const error = new Error(path + ' returned HTTP ' + response.status);
      error.httpStatus = response.status;
      throw error;
    }
    return (await response.text()).trim();
  } finally {
    clearTimeout(timer);
  }
}

export function createSensorHotspot() {
  return onSetupWifi(async () => {
    await request('/standalone', { confirm: '1' }, 5000);
    return HOTSPOT_IP;
  });
}

export function provisionSensor(ssid, password) {
  return onSetupWifi(async () => {
    await request('/wifi-config', { ssid, password }, 5000);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let status;
      try {
        status = await request('/status', null, Math.min(2000, remaining));
      } catch (error) {
        if (error.httpStatus) throw error;
        continue; // Setup AP may change channels while the sensor joins.
      }
      if (isSensorIP(status)) {
        await request('/finish', { confirm: '1' }, 5000);
        return status;
      }
      if (status !== 'Joining target Wi-Fi...' && status !== 'Waiting for credentials.') {
        throw new Error(status || 'Empty status from the sensor.');
      }
    }
    throw new Error('No sensor IP after 30 seconds. Check the setup Wi-Fi and target credentials.');
  });
}

export function checkSetupSensor() {
  return onSetupWifi(async () => {
    const status = await request('/status', null, 2500);

    return (
      status === 'Waiting for credentials.' ||
      status === 'Joining target Wi-Fi...' ||
      isSensorIP(status)
    );
  });
}
