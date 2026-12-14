import TcpSocket from 'react-native-tcp-socket';
import NetInfo from '@react-native-community/netinfo';
import { Buffer } from 'buffer';
import { createPacketTracker } from './utils/packetLoss';

import { isSensorIP, rememberSensorIP } from './sensorSetup';

// Configuração da ligação ao sensor
let sensorHost = '192.168.50.1';
let useHotspot = true;
let pendingSave = false;
let opening = false;
let connected = false;
let disconnectJob = null;
let wifiJob = Promise.resolve();

const MODULE_PORT = 1234;

// ============================================================
// CONFIGURAÇÃO DO PROTOCOLO
// ============================================================

const SYNC_WORD = 0xDEADBEEF;
const SYNC_PATTERN = Buffer.from([0xEF, 0xBE, 0xAD, 0xDE]);
const SYNC_BYTES = 4;

// EMG:
// sync(4) + sensor_id(1) + seq(2) + nsamp(2) + timestamp(4)
const EMG_HEADER_BYTES = SYNC_BYTES + 1 + 2 + 2 + 4;

// battery(2) + crc(2)
const EMG_TRAILER_BYTES = 2 + 2;

// DUAL:
// sync(4) + sensor_id(1) + seq(2) + nsamp(2)
// + imu_samp(2) + timestamp(4)
const DUAL_HEADER_BYTES = SYNC_BYTES + 1 + 2 + 2 + 2 + 4;

// battery(2) + crc(2)
const DUAL_TRAILER_BYTES = 2 + 2;

const MAX_NSAMP = 1024;
const MAX_IMU_SAMP = 64;

const MAX_FRAME_BYTES =
  DUAL_HEADER_BYTES +
  MAX_IMU_SAMP * 8 +
  MAX_NSAMP * 2 +
  DUAL_TRAILER_BYTES;

// Utilizar o modo DUAL para adquirir EMG e IMU individualmente
const IMU_VIA_DUAL = true;
const EMG_VIA_DUAL = true;

// ============================================================
// VARIÁVEIS GLOBAIS
// ============================================================

let socket = null;

let listeners = new Map();
let closeListeners = new Map();

let expectedClose = false;

let emgBuffer = [];
let imuBuffer = [];
let calibBuffer = [];

let monitoring = false;
let calibMode = false;

// Variáveis de diagnóstico
let calibBytes = 0;
let calibFrames = 0;
let firstFramePending = false;

let requestedMode = 'IDLE';
let currentMode = 'IDLE';

let appliedOffset = null;
let appliedFreq = null;

let wifiForced = false;

let packetTracker = createPacketTracker();

let recvBuffer = Buffer.alloc(0);
let textLineBuf = '';

let netUnsubscribe = null;

// ============================================================
// MONITORIZAÇÃO DA LIGAÇÃO WI-FI
// ============================================================

function startWifiWatch() {
  if (netUnsubscribe) return;

  netUnsubscribe = NetInfo.addEventListener((state) => {
    if (!socket) return;

    if (
      state.type !== 'wifi' ||
      state.isConnected === false
    ) {
      console.log(
        '[ModuleService] Wi-Fi do módulo perdida - a fechar ligação.'
      );

      try {
        socket.destroy();
      } catch {}
    }
  });
}

function stopWifiWatch() {
  if (netUnsubscribe) {
    netUnsubscribe();
    netUnsubscribe = null;
  }
}

// Serializa as alterações de encaminhamento da rede
function setModuleWifi(force) {
  const change = wifiJob.then(async () => {
    if (wifiForced === force) return;

    const WifiManager =
      require('react-native-wifi-reborn').default;

    await WifiManager.forceWifiUsageWithOptions(
      force,
      { noInternet: true }
    );

    wifiForced = force;
  });

  wifiJob = change.catch(() => {});

  return change;
}

// ============================================================
// MONITORIZAÇÃO DA BATERIA
// ============================================================

let latestBatteryPercent = null;

const batteryListeners = new Set();

export function getBatteryPercent() {
  return latestBatteryPercent;
}

export function subscribeBattery(listener) {
  batteryListeners.add(listener);

  return () => batteryListeners.delete(listener);
}

function setBatteryPercent(percent) {
  if (percent === latestBatteryPercent) return;

  latestBatteryPercent = percent;

  batteryListeners.forEach(listener => listener());
}

// ============================================================
// PARSING DOS FRAMES BINÁRIOS
// ============================================================

function tryParseBinaryFrames(onData) {
  while (true) {

    // Procurar a palavra de sincronização
    const syncIdx = recvBuffer.indexOf(SYNC_PATTERN);

    if (syncIdx === -1) {
      if (recvBuffer.length > MAX_FRAME_BYTES) {
        recvBuffer = recvBuffer.slice(
          recvBuffer.length - (SYNC_BYTES - 1)
        );
      }

      return;
    }

    // Eliminar bytes anteriores ao SYNC
    if (syncIdx > 0) {
      recvBuffer = recvBuffer.slice(syncIdx);
    }

    const isDual = currentMode === 'DUAL';

    const headerLen = isDual
      ? DUAL_HEADER_BYTES
      : EMG_HEADER_BYTES;

    const trailerLen = isDual
      ? DUAL_TRAILER_BYTES
      : EMG_TRAILER_BYTES;

    // Aguardar pela receção do cabeçalho completo
    if (recvBuffer.length < headerLen) return;

    // Leitura do cabeçalho
    const sensorId = recvBuffer.readUInt8(4);

    const seq = recvBuffer.readUInt16LE(5);

    const nsamp = recvBuffer.readUInt16LE(7);

    const imusamp = isDual
      ? recvBuffer.readUInt16LE(9)
      : 0;

    // Validar os campos do cabeçalho
    if (
      nsamp === 0 ||
      nsamp > MAX_NSAMP ||
      imusamp > MAX_IMU_SAMP
    ) {
      recvBuffer = recvBuffer.slice(SYNC_BYTES);

      continue;
    }

    // Calcular o tamanho total do frame
    const dataEnd =
      headerLen +
      imusamp * 8 +
      nsamp * 2;

    const frameLen = dataEnd + trailerLen;

    // IMPORTANTE:
    // Aguardar pelo frame completo antes de ler a bateria
    if (recvBuffer.length < frameLen) return;

    // Extrair o frame completo
    const frame = recvBuffer.slice(0, frameLen);

    // Remover o frame do buffer de receção
    recvBuffer = recvBuffer.slice(frameLen);

    // Leitura da bateria
    const battery = frame.readUInt16LE(dataEnd);

    const imuOnly = requestedMode === 'IMU';
    const emgOnly = requestedMode === 'EMG';

    // Monitorização da perda de pacotes
    packetTracker.track(seq, {
      emgSamples: imuOnly ? 0 : nsamp,
      imuSamples: emgOnly ? 0 : imusamp,
    });

    let dataOff = headerLen;

    const pitchArr = [];
    const rollArr = [];

    // Extração dos dados da IMU
    if (isDual) {
      for (let i = 0; i < imusamp; i++) {
        pitchArr.push(
          frame.readFloatLE(dataOff)
        );

        dataOff += 4;
      }

      for (let i = 0; i < imusamp; i++) {
        rollArr.push(
          frame.readFloatLE(dataOff)
        );

        dataOff += 4;
      }
    }

    // Extração dos dados de EMG
    const emgArr = [];

    for (let i = 0; i < nsamp; i++) {
      emgArr.push(
        frame.readUInt16LE(dataOff)
      );

      dataOff += 2;
    }

    const imuSamples = pitchArr.map(
      (p, i) => [p, rollArr[i]]
    );

    const emgOut = imuOnly ? [] : emgArr;
    const imuOut = emgOnly ? [] : imuSamples;

    // Mostrar apenas o primeiro frame de cada aquisição
    if (firstFramePending) {
      firstFramePending = false;

      console.log('[ModuleService] RX frame', {
        sensorId,
        seq,
        nsamp,
        imusamp,
        frameLen,
        battery,
      });
    }

    // Guardar os dados de calibração
    if (calibMode) {
      calibFrames++;

      calibBuffer.push(...emgOut);
    }

    // Guardar os dados de monitorização
    if (monitoring) {
      if (!imuOnly) {
        emgBuffer.push(...emgArr);
      }

      if (!emgOnly) {
        imuBuffer.push(...imuSamples);
      }
    }

    const parsed = {
      type: 'FRAME',
      emg: emgOut,
      imu: imuOut,
      battery: battery,
    };

    // Atualizar a percentagem da bateria
    const value = parsed.battery;

    if (
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100
    ) {
      setBatteryPercent(value);
    }

    // Notificar os listeners
    listeners.forEach(
      (cb) => cb(frame, parsed)
    );

    onData && onData(frame, parsed);
  }
}

// ============================================================
// PARSING DE DADOS EM TEXTO
// ============================================================

function parseTextLine(line, onData) {
  const str = line.trim();

  const parts = str
    .split(',')
    .map((s) => parseFloat(s.trim()));

  let parsed;

  if (
    parts.length === 2 &&
    !isNaN(parts[0]) &&
    !isNaN(parts[1])
  ) {
    parsed = {
      type: 'IMU',
      value: parts,
    };

    if (monitoring) {
      imuBuffer.push(parts);
    }
  } else {
    parsed = {
      type: 'TEXT',
      value: str,
    };
  }

  listeners.forEach(
    (cb) => cb(str, parsed)
  );

  onData && onData(str, parsed);
}

// ============================================================
// RECEÇÃO DE DADOS TCP
// ============================================================

function handleIncomingData(data, onData) {
  const chunk = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data, 'utf8');

  // Contabilizar os bytes recebidos durante a calibração
  if (calibMode) {
    calibBytes += chunk.length;
  }

  if (
    currentMode === 'EMG' ||
    currentMode === 'DUAL'
  ) {
    recvBuffer = Buffer.concat([
      recvBuffer,
      chunk,
    ]);

    tryParseBinaryFrames(onData);

  } else {
    textLineBuf += chunk.toString('utf8');

    let nl;

    while (
      (nl = textLineBuf.indexOf('\n')) !== -1
    ) {
      const line = textLineBuf.slice(0, nl);

      textLineBuf = textLineBuf.slice(nl + 1);

      if (line.length) {
        parseTextLine(line, onData);
      }
    }
  }
}

// ============================================================
// SERVIÇO DO MÓDULO
// ============================================================

const moduleService = {

  getConnectedHost() {
    return connected ? sensorHost : null;
  },

  // Selecionar o endereço IP do sensor
  selectEndpoint(
    host,
    {
      hotspot = false,
      saveAfterConnect = false,
    } = {}
  ) {
    if (socket || opening || disconnectJob) {
      throw new Error(
        'Disconnect the sensor before changing its network.'
      );
    }

    if (!isSensorIP(host)) {
      throw new Error(
        'Invalid sensor IP address.'
      );
    }

    sensorHost = host;
    useHotspot = hotspot;
    pendingSave = saveAfterConnect;
  },

  // ==========================================================
  // VERIFICAR SE O MÓDULO ESTÁ ACESSÍVEL
  // ==========================================================

  async isModuleReachable() {
    if (socket) return connected;

    if (opening) return false;

    return new Promise((resolve) => {
      let settled = false;

      const testSocket = TcpSocket.createConnection(
        {
          port: MODULE_PORT,
          host: sensorHost,
        },
        () => {
          if (settled) return;

          settled = true;

          clearTimeout(timer);

          testSocket.destroy();

          resolve(true);
        }
      );

      const timer = setTimeout(() => {
        if (settled) return;

        settled = true;

        testSocket.destroy();

        resolve(false);
      }, 5000);

      testSocket.on('error', () => {
        if (settled) return;

        settled = true;

        clearTimeout(timer);

        testSocket.destroy();

        resolve(false);
      });
    });
  },

  // ==========================================================
  // ESTABELECER LIGAÇÃO TCP
  // ==========================================================

  async connect({
    host = sensorHost,
    onOpen,
    onClose,
    onError,
    onData,
  } = {}) {

    if (connected) {
      onOpen && onOpen();

      return;
    }

    if (socket || opening || disconnectJob) {
      onError && onError(
        new Error(
          'Sensor connection already in progress.'
        )
      );

      return;
    }

    recvBuffer = Buffer.alloc(0);
    textLineBuf = '';

    expectedClose = false;

    opening = true;

    try {
      await setModuleWifi(useHotspot);

      if (expectedClose) {
        throw new Error(
          'Sensor connection cancelled.'
        );
      }

      console.log(
        `[ModuleService] A tentar ligar a ${host}:${MODULE_PORT}`
      );

      // Criar apenas UMA ligação TCP
      const client = TcpSocket.createConnection(
        {
          port: MODULE_PORT,
          host,
        },

        () => {
          if (
            socket !== client ||
            expectedClose
          ) {
            return;
          }

          sensorHost = host;

          connected = true;

          if (pendingSave) {
            rememberSensorIP(host).catch(
              error => {
                console.warn(
                  '[ModuleService] Could not save sensor address:',
                  error
                );
              }
            );

            pendingSave = false;
          }

          console.log(
            `[ModuleService] TCP ligado a ${host}:${MODULE_PORT}`
          );

          try {
            client.setKeepAlive(true, 1000);
          } catch {}

          startWifiWatch();

          onOpen?.();
        }
      );

      // Utilizar o mesmo socket para enviar e receber dados
      socket = client;

      // ------------------------------------------------------
      // RECEÇÃO DE DADOS
      // ------------------------------------------------------

      client.on('data', data => {
        if (
          socket !== client ||
          expectedClose
        ) {
          return;
        }

        handleIncomingData(data, onData);
      });

      // ------------------------------------------------------
      // FECHO DA LIGAÇÃO
      // ------------------------------------------------------

      client.on('close', () => {
        if (socket !== client) return;

        connected = false;

        console.log(
          '[ModuleService] TCP fechado'
        );

        socket = null;

        setBatteryPercent(null);

        appliedOffset = null;
        appliedFreq = null;

        stopWifiWatch();

        setModuleWifi(false).catch(
          error => console.warn(
            '[ModuleService] Wi-Fi release:',
            error
          )
        );

        onClose && onClose();

        if (!expectedClose) {
          closeListeners.forEach(
            (cb) => cb()
          );
        }
      });

      // ------------------------------------------------------
      // ERROS TCP
      // ------------------------------------------------------

      client.on('error', (e) => {
        if (socket !== client) return;

        console.log(
          '[ModuleService] Erro TCP:',
          e?.message ?? e
        );

        onError && onError(e);
      });

    } catch (e) {

      await setModuleWifi(false).catch(
        error => console.warn(
          '[ModuleService] Wi-Fi release:',
          error
        )
      );

      console.log(
        '[ModuleService] Falha ao criar socket TCP:',
        e
      );

      onError && onError(e);

    } finally {
      opening = false;
    }
  },

  // ==========================================================
  // DESLIGAR O MÓDULO
  // ==========================================================

  disconnect() {
    if (disconnectJob) {
      return disconnectJob;
    }

    expectedClose = true;

    connected = false;

    const client = socket;

    socket = null;

    stopWifiWatch();

    setBatteryPercent(null);

    currentMode = 'IDLE';
    requestedMode = 'IDLE';

    appliedOffset = null;
    appliedFreq = null;

    disconnectJob = (async () => {
      if (client) {
        try {
          client.end();

          await new Promise(
            resolve => setTimeout(resolve, 200)
          );

        } finally {
          client.destroy();
        }
      }
    })()
      .finally(() => setModuleWifi(false))
      .finally(() => {
        disconnectJob = null;
      });

    return disconnectJob;
  },

  // ==========================================================
  // GARANTIR A LIGAÇÃO AO SENSOR
  // ==========================================================

  async ensureConnected({
    offsetValue,
    freqValue,
  } = {}) {

    if (!connected) {
      const ok = await new Promise((resolve) => {
        this.connect({
          onOpen: () => resolve(true),
          onError: () => resolve(false),
          onClose: () => resolve(false),
        });
      });

      if (!ok) return false;
    }

    const wait = (ms) =>
      new Promise((r) => setTimeout(r, ms));

    if (!this.isConnected()) return false;

    if (
      offsetValue != null &&
      offsetValue !== appliedOffset
    ) {
      console.log(
        `[ModuleService] A aplicar POT = ${offsetValue}`
      );

      this.sendCommand('POT');

      this.sendCommand(
        String(offsetValue)
      );

      appliedOffset = offsetValue;

      await wait(3200);
    }

    if (!this.isConnected()) return false;

    if (
      freqValue != null &&
      freqValue !== appliedFreq
    ) {
      console.log(
        `[ModuleService] A aplicar FREQ = ${freqValue}`
      );

      this.sendCommand('FREQ');

      this.sendCommand(
        String(freqValue)
      );

      appliedFreq = freqValue;

      await wait(3200);
    }

    return this.isConnected();
  },

  // ==========================================================
  // ENVIO DE COMANDOS
  // ==========================================================

  sendCommand(cmd) {
    if (!socket || !connected) {
      console.warn(
        '[ModuleService] Não foi possível enviar - socket não ligado'
      );

      return false;
    }

    const str = String(cmd);

    const upper = str.toUpperCase();

    let wire = str;

    if (
      ['EMG', 'IMU', 'DUAL', 'IDLE'].includes(upper)
    ) {
      requestedMode = upper;

      const viaDual =
        (upper === 'IMU' && IMU_VIA_DUAL) ||
        (upper === 'EMG' && EMG_VIA_DUAL);

      wire = viaDual ? 'DUAL' : upper;

      currentMode = wire;

      firstFramePending =
        wire === 'EMG' ||
        wire === 'DUAL';

      console.log(
        `[ModuleService] TX ${wire}`
      );

      if (viaDual) {
        const descartado =
          upper === 'IMU' ? 'sEMG' : 'IMU';

        console.log(
          `[ModuleService] Modo ${upper} pedido ao módulo como DUAL (${descartado} descartado na app)`
        );
      }

      recvBuffer = Buffer.alloc(0);

      textLineBuf = '';

      packetTracker.reset();
    }

    socket.write(wire + '\n');

    return true;
  },

  // ==========================================================
  // INICIAR MONITORIZAÇÃO
  // ==========================================================

  startMonitoring(mode) {
    emgBuffer = [];

    imuBuffer = [];

    monitoring = true;

    packetTracker.reset();

    this.sendCommand(mode);
  },

  // ==========================================================
  // PARAR MONITORIZAÇÃO
  // ==========================================================

  stopMonitoring() {
    monitoring = false;

    const packetReport = packetTracker.getReport({
      emgSamplesReceived: emgBuffer.length,

      imuSamplesReceived: imuBuffer.length,

      hasEmg:
        requestedMode === 'EMG' ||
        requestedMode === 'DUAL',

      hasImu:
        requestedMode === 'IMU' ||
        requestedMode === 'DUAL',
    });

    this.sendCommand('IDLE');

    return {
      emgBuffer: [...emgBuffer],
      imuBuffer: [...imuBuffer],
      packetReport,
    };
  },

  // ==========================================================
  // INICIAR CALIBRAÇÃO
  // ==========================================================

  startCalibration() {
    calibBuffer = [];

    calibMode = true;

    calibBytes = 0;

    calibFrames = 0;

    console.log(
      '[ModuleService] Calibração iniciada',
      {
        connected,
        currentMode,
      }
    );
  },

  // ==========================================================
  // PARAR CALIBRAÇÃO
  // ==========================================================

  stopCalibration() {
    calibMode = false;

    console.log(
      `[ModuleService] Calibração: bytes=${calibBytes} frames=${calibFrames} amostras=${calibBuffer.length}`
    );

    return [...calibBuffer];
  },

  // ==========================================================
  // OBTER DADOS RECENTES
  // ==========================================================

  getRecentBuffers(n) {
    const isObj =
      typeof n === 'object' &&
      n !== null;

    const emgN = isObj ? n.emg : n;

    const imuN = isObj ? n.imu : n;

    return {
      emgBuffer:
        emgN > 0
          ? emgBuffer.slice(-emgN)
          : [],

      imuBuffer:
        imuN > 0
          ? imuBuffer.slice(-imuN)
          : [],
    };
  },

  // ==========================================================
  // LISTENERS
  // ==========================================================

  addListener(id, callback) {
    listeners.set(id, callback);
  },

  removeListener(id) {
    listeners.delete(id);
  },

  addCloseListener(id, callback) {
    closeListeners.set(id, callback);
  },

  removeCloseListener(id) {
    closeListeners.delete(id);
  },

  // ==========================================================
  // ESTADO DA LIGAÇÃO
  // ==========================================================

  isConnected() {
    return connected && socket !== null;
  },

  isMonitoring() {
    return monitoring || calibMode;
  },
};

export default moduleService;