import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import SafeAreaView from '../components/SafeAreaView';
import SensorConnectionPicker from '../components/SensorConnectionPicker';
import moduleService from '../moduleService';
import { colors, sharedStyles } from '../utils/shared-Styles';

export default function ScanModulesPage({ navigation }) {
  const [host, setHost] = useState(() => moduleService.getConnectedHost());
  const [pickerOpen, setPickerOpen] = useState(() => !moduleService.getConnectedHost());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
      if (finish()) setError('Não foi possível ligar a ' + address + ':1234. Confirma que o telemóvel está na rede do sensor e tenta novamente.');
    }

    current.timer = setTimeout(fail, 10000);
    moduleService.connect({
      onOpen: () => {
        if (!current.failed && finish()) navigation.navigate('ConnectModule');
      },
      onError: fail,
      onClose: fail,
    }).catch(fail);
  }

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
      if (mounted.current) setPickerOpen(true);
    } catch (e) {
      if (mounted.current) setError('Não foi possível desligar o sensor. Tenta novamente.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor={colors.background} />
      <View style={styles.header}>
        <TouchableOpacity style={sharedStyles.backButton} onPress={() => navigation.goBack()}>
          <Text style={styles.backArrow}>‹</Text>
        </TouchableOpacity>
        <Text style={styles.pageTitle}>Módulos</Text>
        <View style={styles.headerSpacer} />
      </View>
      <ScrollView contentContainerStyle={styles.scroll}>
        <Text style={styles.sectionHeading}>Conectar Módulos</Text>
        {!!host && <View style={[sharedStyles.card, styles.deviceCard]}>
          <Text style={styles.deviceName}>ErgoControl</Text>
          <Text style={styles.deviceIp}>{host}:1234</Text>
        </View>}
        {!!error && <View style={[sharedStyles.helperBox, styles.errorBox]}>
          <Text accessibilityRole="alert" style={[sharedStyles.helperText, styles.errorText]}>{error}</Text>
        </View>}
        <TouchableOpacity disabled={busy} onPress={chooseNetwork} style={[sharedStyles.card, styles.rescanBtn]}>
          <Text style={styles.rescanText}>{host ? 'Alterar rede Wi-Fi' : 'Escolher ligação Wi-Fi'}</Text>
        </TouchableOpacity>
      </ScrollView>
      {!!host && <View style={styles.bottomWrap}>
        <TouchableOpacity disabled={busy} onPress={() => connect(host)} style={sharedStyles.primaryButton}>
          {busy ? <ActivityIndicator color={colors.white} /> :
            <Text style={sharedStyles.primaryButtonText}>Ligar a ErgoControl</Text>}
        </TouchableOpacity>
      </View>}
      {pickerOpen && <SensorConnectionPicker onCancel={() => setPickerOpen(false)} onSelected={connect} />}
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
  deviceCard: {
    backgroundColor: colors.white,
    padding: 16,
    borderWidth: 1,
    marginBottom: 12,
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
