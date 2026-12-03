import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Button, Modal, ScrollView, Text, TextInput, View, TouchableOpacity } from 'react-native';
import moduleService from '../moduleService';
import { createSensorHotspot, provisionSensor, savedSensorIP, isSensorIP } from '../sensorSetup';
import { sharedStyles } from '../utils/shared-Styles';
import {Ionicons} from '@expo/vector-icons';

// Mount for one connection attempt. Parent unmounts on Cancel or onSelected.
export default function SensorConnectionPicker({ onCancel, onSelected }) {
  const [step, setStep] = useState('choose');
  const [host, setHost] = useState('');
  const [ssid, setSsid] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function move(next) {
    setError('');
    setStep(next);
  }

  async function run(action) {
    if (locked.current) return;
    locked.current = true;
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (e) {
      if (mounted.current) setError(e?.message || String(e));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function select(address, hotspot, saveAfterConnect = false) {
    moduleService.selectEndpoint(address, { hotspot, saveAfterConnect });
    onSelected(address);
  }

  async function useSaved() {
    const saved = await savedSensorIP();
    if (!mounted.current) return;
    if (!isSensorIP(saved)) throw new Error('Ainda não há um endereço guardado para o Sensor 2. Escolhe «Nova rede Wi-Fi».');
    setHost(saved);
    move('joinSaved');
  }

  async function configure() {
    const standalone = step === 'setupHotspot';
    const result = standalone ? await createSensorHotspot() : await provisionSensor(ssid, password);
    if (!mounted.current) return;
    setPassword('');
    setHost(result);
    move(standalone ? 'joinHotspot' : 'joinLan');
  }

  const setup = step === 'setupHotspot' || step === 'setupLan';
  const button = (label, action, disabled = false, iconName = null) => {
    const isDisabled = busy || disabled;

    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        style={[sharedStyles.primaryButton, isDisabled && {opacity:0.5}]}
        onPress={action}
        activeOpacity={0.85}
        disabled={isDisabled}
      >
        {iconName && <Ionicons name={iconName} size={30} color='white' />}
        <Text style={sharedStyles.primaryButtonText}>{label}</Text>
      </TouchableOpacity>
      );
    }

  return (
    <Modal visible animationType="slide" onRequestClose={() => { if (!locked.current) onCancel(); }}>
      <ScrollView contentContainerStyle={{ padding: 28, paddingTop: 60, gap: 24 }}
        keyboardShouldPersistTaps="handled">
        <Text style={{ fontSize: 22, fontWeight: '600' }}>Ligar ao Sensor 2 📡</Text>
        {step === 'choose' ? (
          <>
            {button('Criar hotspot', () => move('setupHotspot'), false, 'radio-outline')}
            {button('Usar rede Wi-Fi guardada', () => run(useSaved), false, 'bookmark-outline')}
            {button('Nova rede Wi-Fi', () => move('setupLan'), false, 'wifi-outline')}
          </>
        ) : setup ? (
          <>
            <Text>Nas definições de Wi-Fi do Android, liga-te a “ErgoWear Sensor 2 Setup” e regressa à aplicação.</Text>
            {step === 'setupLan' && <>
              <Text>Introduz os dados da rede à qual o sensor se vai ligar.</Text>
              <TextInput value={ssid} onChangeText={setSsid} placeholder="Nome da rede Wi-Fi (SSID)"
                autoCapitalize="none" autoCorrect={false} editable={!busy} />
              <TextInput value={password} onChangeText={setPassword} placeholder="Palavra-passe da rede Wi-Fi"
                secureTextEntry autoCapitalize="none" autoCorrect={false} editable={!busy} />
            </>}
            {button(step === 'setupHotspot' ? 'Criar hotspot do sensor' : 'Enviar dados da rede',
              () => run(configure), step === 'setupLan' && !ssid.length)}
          </>
        ) : (
          <>
            <Text>{step === 'joinHotspot'
              ? 'Liga-te a “ErgoWear Sensor 2 Hotspot” nas definições de Wi-Fi do Android.'
              : step === 'joinLan' ? 'Liga-te a “' + ssid + '” nas definições de Wi-Fi do Android.'
              : 'Liga-te à mesma rede Wi-Fi do Sensor 2.'}</Text>
            <Text>Endereço do sensor: {host}</Text>
            {button('Ligar', () => run(() => select(host, step === 'joinHotspot', step === 'joinLan')))}
          </>
        )}
        {busy && <ActivityIndicator />}
        {!!error && <Text accessibilityRole="alert">{error}</Text>}
        <>
        {button('Cancelar', onCancel, false, 'close-outline')}
        </>
      </ScrollView>
    </Modal>
  );
}
