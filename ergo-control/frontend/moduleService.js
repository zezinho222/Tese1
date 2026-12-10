import TcpSocket from 'react-native-tcp-socket';
import NetInfo from '@react-native-community/netinfo';
import { Buffer } from 'buffer';
import { createPacketTracker } from './utils/packetLoss';

import { isSensorIP, rememberSensorIP } from './sensorSetup';

// Default for existing callers using the original firmware.
let sensorHost = '192.168.4.1';
let useHotspot = true;
let pendingSave = false;
let opening = false;
let connected = false;
let disconnectJob = null;
let wifiJob = Promise.resolve();

const MODULE_PORT = 1234;

const SYNC_WORD    = 0xDEADBEEF;
const SYNC_PATTERN = Buffer.from([0xEF, 0xBE, 0xAD, 0xDE]);
const SYNC_BYTES   = 4;

// Modo EMG: sync(4) + sensor_id(1) + seq(2) + nsamp(2) + timestamp(4) = 13 bytes
const EMG_HEADER_BYTES  = SYNC_BYTES + 1 + 2 + 2 + 4;
// Trailer = battery(2) + crc(2) = 4 bytes.
const EMG_TRAILER_BYTES = 2 + 2; 

// Modo DUAL: sync(4) + seq(2) + nsamp(2) + imu_samp(2) + timestamp(4) = 14 bytes
const DUAL_HEADER_BYTES  = SYNC_BYTES + 2 + 2 + 2 + 4; 
// Trailer: battery(2) + crc(2)
const DUAL_TRAILER_BYTES = 2 + 2;

// Limites de sanidade, se nsamp/imu_samp lidos vierem acima disto, é sinal
// de que o SYNC encontrado não é o início real de um frame válido neste modo
// (ex: bytes residuais de uma transição de modo)
// Nesse caso, descarta este SYNC e procura o próximo,
// em vez de ficar à espera de um frame gigante
// que nunca vai completar
const MAX_NSAMP    = 1024; // firmware usa sempre 256
const MAX_IMU_SAMP = 64;   // firmware usa no máximo 26

// Maior frame possível dentro dos limites de sanidade acima. Um buffer maior
// do que isto sem nenhum SYNC lá dentro é mesmo lixo e pode ser aparado
const MAX_FRAME_BYTES = DUAL_HEADER_BYTES + MAX_IMU_SAMP * 8 + MAX_NSAMP * 2 + DUAL_TRAILER_BYTES;

// Pedir "IMU" / "EMG" ao módulo como "DUAL" e descartar do lado da app o
// bloco do sensor que não interessa
// Pôr a false para voltar a usar os modos de sensor único do firmware tal e
// qual (IMU em texto, EMG no seu próprio formato binário)
const IMU_VIA_DUAL = true;
const EMG_VIA_DUAL = true;

let socket        = null;
let listeners     = new Map();   
let closeListeners = new Map();  
let expectedClose  = false;      
let emgBuffer     = [];          // buffer de monitorização EMG
let imuBuffer     = [];          // buffer de monitorização IMU, cada item é [pitch, roll]
let calibBuffer   = [];          // buffer exclusivo da calibração
let monitoring    = false;
let calibMode     = false;

let requestedMode = 'IDLE';
let currentMode   = 'IDLE';
let appliedOffset = null;
let appliedFreq   = null;
let wifiForced    = false;       

// Contador de perda de pacotes, usa o campo `seq` do cabeçalho de cada frame como ID do pacote
// É reiniciado sempre que se muda de modo e lido no fim da monitorização.
let packetTracker = createPacketTracker();

let recvBuffer    = Buffer.alloc(0);   // buffer de receção acumulado
let textLineBuf   = '';                // buffer de linha 
let netUnsubscribe = null;             // listener de conectividade, deteta perda da Wi-Fi do módulo

// Ouve a rede do telemóvel e fecha o socket assim que a Wi-Fi do módulo desaparece
function startWifiWatch() {
  if (netUnsubscribe) return;
  netUnsubscribe = NetInfo.addEventListener((state) => {
    if (!socket) return; 
    if (state.type !== 'wifi' || state.isConnected === false) {
      console.log('[ModuleService] Wi-Fi do módulo perdida - a fechar ligação.');
      try { socket.destroy(); } catch {}
    }
  });
}

// Remove o listener de rede registado em startWifiWatch(), quando já não é preciso vigiar
function stopWifiWatch() {
  if (netUnsubscribe) {
    netUnsubscribe();
    netUnsubscribe = null;
  }
}

// Serialize routing changes so a late release cannot undo a new bind.
function setModuleWifi(force) {
  const change = wifiJob.then(async () => {
    if (wifiForced === force) return;
    const WifiManager = require('react-native-wifi-reborn').default;
    await WifiManager.forceWifiUsageWithOptions(force, { noInternet: true });
    wifiForced = force;
  });
  wifiJob = change.catch(() => {});
  return change;
}

// Parsing de frames binários (EMG / DUAL)
/* Faz parsing dos frames binários (EMG/DUAL) acumulados em recvBuffer
// Localiza o SYNC
// Valida e extrai as amostras de cada frame completo
// Alimenta os buffers de monitorização/calibração
// Notifica os listeners
*/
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

function tryParseBinaryFrames(onData) {
  while (true) {
    const syncIdx = recvBuffer.indexOf(SYNC_PATTERN);
    if (syncIdx === -1) {
      if (recvBuffer.length > MAX_FRAME_BYTES) {
        recvBuffer = recvBuffer.slice(recvBuffer.length - (SYNC_BYTES - 1));
      }
      return;
    }
    if (syncIdx > 0) recvBuffer = recvBuffer.slice(syncIdx);

    const isDual     = currentMode === 'DUAL';
    const headerLen  = isDual ? DUAL_HEADER_BYTES : EMG_HEADER_BYTES;
    const trailerLen = isDual ? DUAL_TRAILER_BYTES : EMG_TRAILER_BYTES;
    if (recvBuffer.length < headerLen) return;

    const seq     = isDual ? recvBuffer.readUInt16LE(SYNC_BYTES)
                           : recvBuffer.readUInt16LE(SYNC_BYTES + 1);
    const nsamp   = isDual ? recvBuffer.readUInt16LE(SYNC_BYTES + 2)
                           : recvBuffer.readUInt16LE(SYNC_BYTES + 1 + 2);
    const imusamp = isDual ? recvBuffer.readUInt16LE(SYNC_BYTES + 2 + 2)
                           : 0;

    if (nsamp === 0 || nsamp > MAX_NSAMP || imusamp > MAX_IMU_SAMP) {
      recvBuffer = recvBuffer.slice(SYNC_BYTES);
      continue;
    }


    const battery = recvBuffer.readUInt16LE(headerLen + nsamp * 2 + imusamp * 8);

    // dataEnd = fim das amostras
    const dataEnd  = headerLen + imusamp * 8 + nsamp * 2;

    const frameLen = dataEnd + trailerLen;

    if (recvBuffer.length < dataEnd) return;
    let nextSync = recvBuffer.indexOf(SYNC_PATTERN, SYNC_BYTES);
    while (nextSync !== -1 && nextSync < dataEnd) {
      nextSync = recvBuffer.indexOf(SYNC_PATTERN, nextSync + 1);
    }

    let consume;
    if (nextSync === -1) {
      // Frame seguinte ainda não chegou: espera até haver folga suficiente
      // para ter a certeza de que ele não vinha logo a seguir.
      if (recvBuffer.length < frameLen + SYNC_BYTES + 4) return;
      consume = Math.min(frameLen, recvBuffer.length);
    } else {
      consume = Math.min(frameLen, nextSync);
    }

    const frame = recvBuffer.slice(0, consume);
    recvBuffer  = recvBuffer.slice(consume);

    const imuOnly = requestedMode === 'IMU';
    const emgOnly = requestedMode === 'EMG';

    packetTracker.track(seq, {
      emgSamples: imuOnly ? 0 : nsamp,
      imuSamples: emgOnly ? 0 : imusamp,
    });

    let dataOff = headerLen;
    const pitchArr = [];
    const rollArr  = [];
    if (isDual) {
      for (let i = 0; i < imusamp; i++) { pitchArr.push(frame.readFloatLE(dataOff)); dataOff += 4; }
      for (let i = 0; i < imusamp; i++) { rollArr.push(frame.readFloatLE(dataOff));  dataOff += 4; }
    }
    const emgArr = [];
    for (let i = 0; i < nsamp; i++) { emgArr.push(frame.readUInt16LE(dataOff)); dataOff += 2; }
    const imuSamples = pitchArr.map((p, i) => [p, rollArr[i]]);

    const emgOut  = imuOnly ? [] : emgArr;
    const imuOut  = emgOnly ? [] : imuSamples;

    if (calibMode) calibBuffer.push(...emgOut); // calibração é sempre EMG/DUAL, nunca IMU
    if (monitoring) {
      if (!imuOnly) emgBuffer.push(...emgArr);
      if (!emgOnly) imuBuffer.push(...imuSamples);
    }

    const parsed = { type: 'FRAME', emg: emgOut, imu: imuOut, battery: battery};

    const value = parsed.battery;

    if (Number.isInteger(value) && value >= 0 && value <= 100) {
      setBatteryPercent(value);
    }
    listeners.forEach((cb) => cb(frame, parsed));
    onData && onData(frame, parsed);
  }
}

// Parsing de linhas de texto (modo IMU) 

function parseTextLine(line, onData) {
  const str = line.trim();
  const parts = str.split(',').map((s) => parseFloat(s.trim()));

  let parsed;
  if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
    parsed = { type: 'IMU', value: parts }; // [pitch, roll]
    if (monitoring) imuBuffer.push(parts);
  } else {
    parsed = { type: 'TEXT', value: str };
  }
  listeners.forEach((cb) => cb(str, parsed));
  onData && onData(str, parsed);
}

// decide se os dados recebidos vão para o parser binário ou para o parser de texto, consoante o currentMode
function handleIncomingData(data, onData) {
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');

  if (currentMode === 'EMG' || currentMode === 'DUAL') {
    recvBuffer = Buffer.concat([recvBuffer, chunk]);
    tryParseBinaryFrames(onData);
  } else {
    textLineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = textLineBuf.indexOf('\n')) !== -1) {
      const line = textLineBuf.slice(0, nl);
      textLineBuf = textLineBuf.slice(nl + 1);
      if (line.length) parseTextLine(line, onData);
    }
  }
}

// 
const moduleService = {
  getConnectedHost() {
    return connected ? sensorHost : null;
  },

  selectEndpoint(host, { hotspot = false, saveAfterConnect = false } = {}) {
    if (socket || opening || disconnectJob) throw new Error('Disconnect the sensor before changing its network.');
    if (!isSensorIP(host)) throw new Error('Invalid sensor IP address.');
    sensorHost = host;
    useHotspot = hotspot;
    pendingSave = saveAfterConnect;
  },

  // Testa se o módulo responde numa ligação TCP
  async isModuleReachable() {
    if (socket) return connected;
    if (opening) return false;
    return new Promise((resolve) => {
      let settled = false;
      const testSocket = TcpSocket.createConnection(
        { port: MODULE_PORT, host: sensorHost },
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
        resolve(false);
      });
    });
  },

  // Estabelece a ligação TCP ao módulo
  async connect({ onOpen, onClose, onError, onData } = {}) {
    if (connected) {
      onOpen && onOpen();
      return;
    }
    if (socket || opening || disconnectJob) {
      onError && onError(new Error('Sensor connection already in progress.'));
      return;
    }

    recvBuffer = Buffer.alloc(0);
    textLineBuf = '';
    expectedClose = false;

    opening = true;
    try {
      await setModuleWifi(useHotspot);
      if (expectedClose) throw new Error('Sensor connection cancelled.');
      const client = TcpSocket.createConnection(
        { port: MODULE_PORT, host: sensorHost },
        () => {
          if (socket !== client) return;
          connected = true;
          if (pendingSave) {
            rememberSensorIP(sensorHost).catch(error => {
              console.warn('[ModuleService] Could not save sensor address:', error);
            });
            pendingSave = false;
          }
          console.log(`[ModuleService] TCP ligado a ${sensorHost}:${MODULE_PORT}`);
          try { socket.setKeepAlive(true, 1000); } catch {}
          startWifiWatch();

          setTimeout(() => {
            if (socket === client) onOpen && onOpen();
          }, 300);
        }
      );

      socket = client;
      client.on('data', (data) => {
        if (socket === client) handleIncomingData(data, onData);
      });

      client.on('close', () => {
        if (socket !== client) { onClose && onClose(); return; }
        connected = false;
        console.log('[ModuleService] TCP fechado');
        socket = null;
        appliedOffset = null;
        appliedFreq   = null;
        stopWifiWatch();
        setModuleWifi(false).catch(error => console.warn('[ModuleService] Wi-Fi release:', error));
        onClose && onClose();
        if (!expectedClose) {
          // Ligação caiu sem ter sido pedida (si do alcance da
          // Wi-Fi do módulo, ou o módulo desligou-se)
          closeListeners.forEach((cb) => cb());
        }
      });

      client.on('error', (e) => {
        if (socket !== client) return;
        console.log('[ModuleService] Erro TCP:', e?.message ?? e);
        onError && onError(e);
      });
    } catch (e) {
      await setModuleWifi(false).catch(error => console.warn('[ModuleService] Wi-Fi release:', error));
      console.log('[ModuleService] Falha ao criar socket TCP:', e);
      onError && onError(e);
    } finally {
      opening = false;
    }
  },

  // Fecha a ligação
  disconnect() {
    if (disconnectJob) return disconnectJob;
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
          await new Promise(resolve => setTimeout(resolve, 200));
        } finally {
          client.destroy();
        }
      }
    })().finally(() => setModuleWifi(false)).finally(() => { disconnectJob = null; });
    return disconnectJob;
  },
  async ensureConnected({ offsetValue, freqValue } = {}) {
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

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    if (offsetValue != null && offsetValue !== appliedOffset) {
      console.log(`[ModuleService] A aplicar POT = ${offsetValue}`);
      this.sendCommand('POT');
      this.sendCommand(String(offsetValue));
      appliedOffset = offsetValue;
      await wait(3200);
    }
    if (freqValue != null && freqValue !== appliedFreq) {
      console.log(`[ModuleService] A aplicar FREQ = ${freqValue}`);
      this.sendCommand('FREQ');
      this.sendCommand(String(freqValue));
      appliedFreq = freqValue;
      await wait(3200);
    }
    return true;
  },

  // Envia comandos ao módulo (EMG IMU DUAL IDLE)
  sendCommand(cmd) {
    if (!socket) {
      console.warn('[ModuleService] Não foi possível enviar - socket não ligado');
      return false;
    }
    const str = String(cmd);
    const upper = str.toUpperCase();

    // O que segue mesmo para o módulo. Só difere do pedido nos casos
    let wire = str;

    if (['EMG', 'IMU', 'DUAL', 'IDLE'].includes(upper)) {
      requestedMode = upper;
      const viaDual = (upper === 'IMU' && IMU_VIA_DUAL) || (upper === 'EMG' && EMG_VIA_DUAL);
      wire = viaDual ? 'DUAL' : upper;
      currentMode = wire;
      if (viaDual) {
        const descartado = upper === 'IMU' ? 'sEMG' : 'IMU';
        console.log(`[ModuleService] Modo ${upper} pedido ao módulo como DUAL (${descartado} descartado na app)`);
      }
      recvBuffer = Buffer.alloc(0);
      textLineBuf = '';
      packetTracker.reset();
    }

    socket.write(wire + '\n');
    return true;
  },

  // Inicia uma sessão de monitorização
  startMonitoring(mode) {
    emgBuffer = [];
    imuBuffer = [];
    monitoring = true;
    packetTracker.reset();
    this.sendCommand(mode);
  },

  // Para uma sessão de monitorização
  stopMonitoring() {
    monitoring = false;
    const packetReport = packetTracker.getReport({
      emgSamplesReceived: emgBuffer.length,
      imuSamplesReceived: imuBuffer.length,
      hasEmg: requestedMode === 'EMG' || requestedMode === 'DUAL',
      hasImu: requestedMode === 'IMU' || requestedMode === 'DUAL',
    });

    this.sendCommand('IDLE');

    return {
      emgBuffer: [...emgBuffer],
      imuBuffer: [...imuBuffer],
      packetReport,
    };
  },

  // Inicia a calibração
  startCalibration() {
    calibBuffer = [];
    calibMode = true;
  },

  // Para a calibração
  stopCalibration() {
    calibMode = false;
    return [...calibBuffer];
  },

  /* Devolve só os últimos n pontos de cada buffer (emg/imu), evitando copiar o
     array todo. Aceita um número (mesmo n para os dois buffers) ou um objeto
     { emg, imu } - necessário porque o sEMG e o IMU são amostrados a
     frequências diferentes, pelo que uma janela de N segundos corresponde a um
     nº de amostras diferente em cada um. */
  getRecentBuffers(n) {
    const isObj = typeof n === 'object' && n !== null;
    const emgN = isObj ? n.emg : n;
    const imuN = isObj ? n.imu : n;
    // slice(-0) devolveria o array inteiro, daí o tratamento explícito do 0
    return {
      emgBuffer: emgN > 0 ? emgBuffer.slice(-emgN) : [],
      imuBuffer: imuN > 0 ? imuBuffer.slice(-imuN) : [],
    };
  },

  // Regista um callback a ser chamado sempre que chega um frame/linha do módulo
  addListener(id, callback) {
    listeners.set(id, callback);
  },
  
  // Remove o callback registado em addListener() com o mesmo id
  removeListener(id) {
    listeners.delete(id);
  },

  // Callback chamado só quando a ligação cai de forma inesperada
  addCloseListener(id, callback) {
    closeListeners.set(id, callback);
  },

  // Remove o callback registado em addCloseListener() com o mesmo id
  removeCloseListener(id) {
    closeListeners.delete(id);
  },

  // Se há socket ativo
  isConnected() {
    return socket !== null;
  },

  // Se está a decorrer uma monitorização ou calibração
  isMonitoring() {
    return monitoring || calibMode;
  },
};

export default moduleService;