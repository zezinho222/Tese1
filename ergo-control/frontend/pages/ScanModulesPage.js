import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import SafeAreaView from '../components/SafeAreaView';
import SensorConnectionPicker from '../components/SensorConnectionPicker';
import moduleService from '../moduleService';
import { checkSetupSensor, isSensorIP, savedSensorIP } from '../sensorSetup';
import { colors, sharedStyles } from '../utils/shared-Styles';

export default function ScanModulesPage({ navigation }) {
  const [host, setHost] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [scanning, setScanning] = useState(true);
  const [found, setFound] = useState(false);
  const [saved, setSaved] = useState(false);
  const [selected, setSelected] = useState(false);
  const [scanNumber, setScanNumber] = useState(0);

  const pulse = useRef(new Animated.Value(1)).current;
  const attempt = useRef(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;

      if (attempt.current) {
        clearTimeout(attempt.current.timer);
        attempt.current = null;
        moduleService.disconnect().catch(console.warn);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;

    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1.12,
          duration: 700,
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 1,
          duration: 700,
          useNativeDriver: true,
        }),
      ])
    );

    animation.start();

    async function scan() {
      const knownAddress = await savedSensorIP().catch(() => null);
      if (!active) return;

      const reachable =
        !moduleService.isMonitoring() &&
        (await checkSetupSensor().catch(() => false));

      if (!active) return;

      setFound(reachable);
      setSaved(isSensorIP(knownAddress));

      if (!reachable) {
        setError(
          'Rede de configuração não detetada. Liga-te a “ErgoWear Sensor 2 Setup” ' +
          'e volta a procurar, ou continua para escolher a rede.'
        );
      }

      setScanning(false);
      animation.stop();
    }

    scan();

    return () => {
      active = false;
      animation.stop();
    };
  }, [scanNumber, pulse]);

  function doScan() {
    setError('');
    setSelected(false);
    setFound(false);
    setSaved(false);
    setScanning(true);
    setScanNumber(number => number + 1);
  }

  // Botão "Ligar" do ecrã de procura: abre as três opções Wi-Fi.
  async function chooseNetwork() {
    if (busy) return;

    if (moduleService.isMonitoring()) {
      setError('Termina a monitorização ou a calibração antes de mudar de rede.');
      return;
    }

    setBusy(true);
    setError('');

    try {
      await moduleService.disconnect();

      if (mounted.current) {
        setPickerOpen(true);
      }
    } catch (e) {
      if (mounted.current) {
        setError('Não foi possível desligar o sensor. Tenta novamente.');
      }
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  }

  // O seletor chama esta função depois de o utilizador confirmar a rede.
  function connect(address) {
    if (attempt.current) return;

    setHost(address);
    setPickerOpen(false);
    setError('');
    setBusy(true);

    const current = {};
    attempt.current = current;

    function finish() {
      if (attempt.current !== current) return false;

      clearTimeout(current.timer);
      attempt.current = null;
      setBusy(false);
      return true;
    }

    async function fail() {
      if (attempt.current !== current || current.failed) return;

      current.failed = true;
      clearTimeout(current.timer);

      try {
        await moduleService.disconnect();
      } catch (e) {
        console.warn('[ScanModulesPage]', e);
      }

      if (finish()) {
        setError(
          `Não foi possível ligar a ${address}:1234. ` +
          'Confirma que o telemóvel está na rede do sensor e tenta novamente.'
        );
      }
    }

    current.timer = setTimeout(fail, 10000);

    moduleService.connect({
      host: address,

      onOpen: () => {
        console.log('[ScanModulesPage] onOpen recebido');

        if (!current.failed && finish()) {
          console.log('[ScanModulesPage] A abrir ConnectModule');
          navigation.replace('ConnectModule');
        }
      },

      onError: (e) => {
        console.log('[ScanModulesPage] Erro:', e);
        fail();
      },

      onClose: () => {
        console.log('[ScanModulesPage] Ligação fechada');
        fail();
      },
    }).catch(fail);
  }

  if (pickerOpen) {
    return (
      <SensorConnectionPicker
        onCancel={() => setPickerOpen(false)}
        onSelected={connect}
      />
    );
  }

  const hasDevice = found || saved;
  const canChoose = !scanning && !busy && found && selected;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar
        barStyle="dark-content"
        backgroundColor={colors.background}
      />

      <View style={styles.header}>
        <TouchableOpacity
          style={sharedStyles.backButton}
          onPress={() => navigation.goBack()}
        >
          <Text style={styles.backArrow}>‹</Text>
        </TouchableOpacity>

        <Text style={styles.pageTitle}>Módulos</Text>
        <View style={styles.headerSpacer} />
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.sectionHeading}>Conectar Módulos</Text>

        <View style={styles.stepper}>
          <View style={styles.stepActive}>
            <Text style={styles.stepNumber}>1</Text>
          </View>

          <View style={[styles.stepLine, { backgroundColor: colors.border }]} />

          <View style={styles.stepInactive}>
            <Text style={styles.stepNumberInactive}>2</Text>
          </View>

          <View style={styles.stepLabels}>
            <Text style={styles.stepLabelActive}>Procurar</Text>
            <Text style={styles.stepLabelInactive}>Selecionar</Text>
          </View>
        </View>

        <Text style={styles.sectionLabel}>DISPOSITIVO</Text>

        {scanning && (
          <View style={styles.scanningWrap}>
            <Animated.View
              style={[
                styles.scanningIconCircle,
                {
                  backgroundColor: colors.infoBorder,
                  transform: [{ scale: pulse }],
                },
              ]}
            >
              <Text style={styles.scanningIcon}>📡</Text>
            </Animated.View>

            <Text style={styles.scanningText}>
              A procurar módulo em 192.168.4.1…
            </Text>

            <ActivityIndicator
              color={colors.primary}
              style={{ marginTop: 8 }}
            />
          </View>
        )}

        {!scanning && hasDevice && (
          <TouchableOpacity
            style={[
              sharedStyles.card,
              styles.deviceCard,
              selected && { borderColor: colors.secondary, borderWidth: 2 },
            ]}
            disabled={busy}
            onPress={() => setSelected(value => !value)}
            activeOpacity={0.82}
          >
            <View
              style={[
                sharedStyles.iconCircle,
                styles.deviceIconCircle,
                {
                  backgroundColor: selected
                    ? colors.secondary + '25'
                    : colors.cardBg,
                },
              ]}
            >
              <Text style={styles.deviceIcon}>📶</Text>
            </View>

            <View style={styles.deviceInfo}>
              <Text
                style={[
                  styles.deviceName,
                  selected && { color: colors.secondary },
                ]}
              >
                ErgoWear Sensor 2
              </Text>

              <Text style={styles.deviceIp}>
                {found
                  ? 'Detetado na rede de configuração'
                  : 'Perfil guardado neste telemóvel'}
              </Text>
            </View>

            <View
              style={[
                sharedStyles.checkboxCircle,
                selected && sharedStyles.checkboxSelected,
              ]}
            >
              {selected && <View style={sharedStyles.checkboxDot} />}
            </View>
          </TouchableOpacity>
        )}

        {busy && !!host && (
          <Text style={styles.scanningText}>A ligar a {host}:1234…</Text>
        )}

        {!scanning && error !== '' && (
          <View style={[sharedStyles.helperBox, styles.errorBox]}>
            <Text style={[sharedStyles.helperText, styles.errorText]}>
              {error}
            </Text>
          </View>
        )}

        {!scanning && (
          <TouchableOpacity
            style={[sharedStyles.card, styles.rescanBtn]}
            disabled={busy}
            onPress={doScan}
            activeOpacity={0.82}
          >
            <Text style={styles.rescanIcon}>🔄</Text>
            <Text style={styles.rescanText}>Voltar a procurar</Text>
          </TouchableOpacity>
        )}
      </ScrollView>

      <View style={styles.bottomWrap}>
        <TouchableOpacity
          style={[
            sharedStyles.primaryButton,
            { backgroundColor: canChoose ? colors.secondary : colors.disabled },
            !canChoose && { opacity: 0.85 },
          ]}
          onPress={chooseNetwork}
          activeOpacity={0.85}
          disabled={!canChoose}
        >
          {busy ? (
            <ActivityIndicator color={colors.white} />
          ) : (
            <Text style={sharedStyles.primaryButtonText}>
              {scanning || (hasDevice && !selected)
                ? 'Seleciona o dispositivo'
                : 'Ligar'}
            </Text>
          )}
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 4,
  },
  backArrow: {
    fontSize: 32,
    color: colors.text.primary,
    fontWeight: '600',
    lineHeight: 32,
  },
  pageTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text.primary,
  },
  headerSpacer: {
    width: 50,
  },
  scroll: {
    paddingHorizontal: 20,
    paddingBottom: 16,
  },
  sectionHeading: {
    fontSize: 24,
    fontWeight: '800',
    color: colors.text.primary,
    marginTop: 8,
    marginBottom: 24,
    letterSpacing: -0.5,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.text.secondary,
    letterSpacing: 0.8,
    marginBottom: 12,
    marginTop: 12,
  },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 36,
    position: 'relative',
  },
  stepActive: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepNumber: {
    color: colors.white,
    fontWeight: '800',
    fontSize: 16,
  },
  stepLine: {
    flex: 1,
    height: 2,
    marginHorizontal: 8,
    maxWidth: 40,
  },
  stepInactive: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.disabled,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepNumberInactive: {
    color: colors.white,
    fontWeight: '800',
    fontSize: 16,
  },
  stepLabels: {
    position: 'absolute',
    bottom: -22,
    left: 0,
    right: 0,
    flexDirection: 'row',
    gap: 48,
    paddingLeft: 4,
  },
  stepLabelActive: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.primary,
  },
  stepLabelInactive: {
    fontSize: 12,
    fontWeight: '500',
    color: colors.text.secondary,
    marginLeft: 4,
  },
  scanningWrap: {
    alignItems: 'center',
    paddingVertical: 32,
    gap: 12,
  },
  scanningIconCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 4,
  },
  scanningIcon: {
    fontSize: 34,
  },
  scanningText: {
    fontSize: 14,
    color: colors.text.secondary,
    fontWeight: '500',
    textAlign: 'center',
    lineHeight: 20,
  },
  deviceCard: {
    backgroundColor: colors.white,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 16,
    paddingRight: 16,
    borderWidth: 1,
    marginBottom: 12,
  },
  deviceIconCircle: {
    marginLeft: 12,
    marginRight: 14,
    borderWidth: 1,
    borderColor: colors.border,
    width: 48,
    height: 48,
    borderRadius: 12,
  },
  deviceIcon: {
    fontSize: 22,
  },
  deviceInfo: {
    flex: 1,
    gap: 3,
  },
  deviceName: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.text.primary,
  },
  deviceIp: {
    fontSize: 12,
    color: colors.text.secondary,
    fontWeight: '500',
  },
  errorBox: {
    backgroundColor: colors.redBackground,
    borderColor: colors.text.red + '30',
    marginBottom: 12,
  },
  errorText: {
    color: colors.text.red,
    fontStyle: 'normal',
    textAlign: 'center',
  },
  rescanBtn: {
    backgroundColor: colors.white,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderWidth: 1,
    gap: 8,
    marginTop: 4,
  },
  rescanIcon: {
    fontSize: 18,
  },
  rescanText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.primary,
  },
  bottomWrap: {
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
});
