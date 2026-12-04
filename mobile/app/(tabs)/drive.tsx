import { useMemo, useState } from 'react'
import { ActivityIndicator, Alert, ScrollView, Text, View, Linking } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { useRouter } from 'expo-router'
import { GlassCard } from '@/components/GlassCard'
import { PrimaryButton } from '@/components/PrimaryButton'
import { FatigueModal } from '@/components/FatigueModal'
import { colors, typography, fib, radii } from '@/lib/theme'
import { WEB_URL } from '@/lib/constants'
import { useVehicles } from '@/hooks/useVehicles'
import { useTrip } from '@/hooks/useTrip'
import { TripTrackerRN } from '@/lib/trip-tracker'
import type { VehicleRow } from '@/lib/trip-api'
import { apiFatigueLog } from '@/lib/trip-api'
import { getFatigueSignal, type FatigueSignal } from '@/lib/health'

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h > 0) return `${h}h${m.toString().padStart(2, '0')}`
  return `${m}:${s.toString().padStart(2, '0')}`
}

function formatDistance(m: number): string {
  if (m < 1000) return `${m} m`
  return `${(m / 1000).toFixed(2)} km`
}

function vehicleLabel(v: VehicleRow): string {
  const parts = [v.brand, v.model].filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : v.vehicle_type.toUpperCase()
}

export default function Drive() {
  const router = useRouter()
  const { vehicles, primary, loading: vehiclesLoading, error: vehiclesError, refresh } = useVehicles()
  const { state, start, pause, resume, stop, cancel } = useTrip()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [fatigueSignal, setFatigueSignal] = useState<FatigueSignal | null>(null)
  const [fatigueModalVisible, setFatigueModalVisible] = useState(false)
  const [pendingStartVehicleId, setPendingStartVehicleId] = useState<string | null>(null)

  const vehicleId = useMemo(
    () => selectedId ?? primary?.id ?? null,
    [selectedId, primary],
  )

  async function launchTrip(finalVehicleId: string) {
    setBusy(true)
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    const perms = await TripTrackerRN.requestPermissions(false)
    if (!perms.foreground) {
      setBusy(false)
      Alert.alert('Géolocalisation', perms.errorMessage ?? 'Permission refusée.')
      return
    }
    const { error } = await start({ vehicle_id: finalVehicleId, trip_mode: 'solo' })
    setBusy(false)
    if (error) {
      Alert.alert('Démarrage impossible', error)
    }
  }

  async function handleStart() {
    if (!vehicleId) {
      Alert.alert('Véhicule requis', 'Ajoute un véhicule depuis le site web pour démarrer un trajet.')
      return
    }
    setBusy(true)
    // NAMA check fatigue avant de lancer.
    const signal = await getFatigueSignal()
    setFatigueSignal(signal)
    // Log non-bloquant pour historique.
    void apiFatigueLog({
      trip_id: null,
      level: signal.level,
      hrv_ms: signal.hrv_ms,
      sleep_hours: signal.sleep_hours,
      source: signal.source,
      acknowledged: signal.level < 2,
    })
    if (signal.level >= 2) {
      setBusy(false)
      setPendingStartVehicleId(vehicleId)
      setFatigueModalVisible(true)
      return
    }
    setBusy(false)
    await launchTrip(vehicleId)
  }

  async function handleFatigueAcknowledge() {
    setFatigueModalVisible(false)
    const vId = pendingStartVehicleId
    setPendingStartVehicleId(null)
    if (fatigueSignal) {
      void apiFatigueLog({
        trip_id: null,
        level: fatigueSignal.level,
        hrv_ms: fatigueSignal.hrv_ms,
        sleep_hours: fatigueSignal.sleep_hours,
        source: fatigueSignal.source,
        acknowledged: true,
      })
    }
    if (vId) await launchTrip(vId)
  }

  function handleFatigueCancel() {
    setFatigueModalVisible(false)
    setPendingStartVehicleId(null)
  }

  async function handleStop() {
    if (busy) return
    setBusy(true)
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    const res = await stop()
    setBusy(false)
    if (res.error) {
      Alert.alert('Finalisation impossible', res.error)
      return
    }
    if (res.score) {
      Alert.alert(
        'Trajet terminé 🌱',
        res.score.safety_score === null || res.score.eco_score === null
          ? 'Données insuffisantes pour évaluer ce trajet.'
          : `Indices de conduite observée · ${res.score.safety_score}/100 sécurité · ${res.score.eco_score}/100 éco\n` +
            `${formatDistance(res.distance_km * 1000)} en ${formatDuration(res.duration_sec)}\n` +
            `${res.score.seeds_earned} Graines`,
      )
    }
  }

  async function handleCancel() {
    if (busy) return
    Alert.alert(
      'Annuler le trajet ?',
      'Aucun score ne sera enregistré.',
      [
        { text: 'Non', style: 'cancel' },
        {
          text: 'Annuler',
          style: 'destructive',
          onPress: async () => {
            setBusy(true)
            await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
            const { error } = await cancel()
            setBusy(false)
            if (error) Alert.alert('Annulation impossible', error)
          },
        },
      ],
    )
  }

  const isActive = state.status === 'active' || state.status === 'paused'
  const moving = (state.current_speed_kmh ?? 0) > 0
  const canStart = !isActive && !busy && vehicleId !== null

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.dark.bgVoid }}>
      <FatigueModal
        visible={fatigueModalVisible}
        signal={fatigueSignal}
        onAcknowledge={handleFatigueAcknowledge}
        onCancel={handleFatigueCancel}
      />
      <ScrollView contentContainerStyle={{ padding: fib.md, gap: fib.md, paddingBottom: fib.xl }}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.dark.textMuted, fontSize: typography.body.sm }}>
            Conduire en conscience
          </Text>
          <Text
            style={{
              color: colors.dark.textPrimary,
              fontSize: typography.display.md,
              fontWeight: '800',
            }}
          >
            SAFE & GREEN DRIVE
          </Text>
        </View>

        {isActive ? (
          <GlassCard style={{ gap: fib.sm }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: fib.xs }}>
              <Text
                style={{
                  color: colors.accent.primary,
                  fontSize: typography.body.sm,
                  fontWeight: '700',
                  textTransform: 'uppercase',
                }}
              >
                {state.status === 'paused' ? 'Trajet en pause' : 'Trajet en cours'}
              </Text>
              {state.sensors_active ? (
                <View
                  testID="drive-sensors-badge"
                  style={{
                    backgroundColor: 'rgba(16,185,129,0.15)',
                    borderRadius: radii.sm,
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                  }}
                >
                  <Text
                    style={{
                      color: colors.semantic.success,
                      fontSize: typography.body.xs,
                      fontWeight: '700',
                    }}
                  >
                    SENSORS ON
                  </Text>
                </View>
              ) : null}
            </View>
            <View style={{ flexDirection: 'row', gap: fib.md }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.dark.textMuted, fontSize: typography.body.xs }}>
                  DISTANCE
                </Text>
                <Text
                  style={{
                    color: colors.dark.textPrimary,
                    fontSize: typography.display.sm,
                    fontWeight: '700',
                  }}
                  testID="drive-distance"
                >
                  {formatDistance(state.distance_m)}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.dark.textMuted, fontSize: typography.body.xs }}>
                  DURÉE
                </Text>
                <Text
                  style={{
                    color: colors.dark.textPrimary,
                    fontSize: typography.display.sm,
                    fontWeight: '700',
                  }}
                  testID="drive-duration"
                >
                  {formatDuration(state.duration_sec)}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: 'row', gap: fib.md }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.dark.textMuted, fontSize: typography.body.xs }}>
                  VITESSE GPS INDICATIVE
                </Text>
                <Text
                  style={{
                    color: colors.dark.textPrimary,
                    fontSize: typography.body.lg,
                    fontWeight: '600',
                  }}
                >
                  {state.current_speed_kmh === null ? 'Indisponible' : `${Math.round(state.current_speed_kmh)} km/h`}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.dark.textMuted, fontSize: typography.body.xs }}>
                  ÉVÉNEMENTS
                </Text>
                <Text
                  style={{
                    color: colors.dark.textPrimary,
                    fontSize: typography.body.lg,
                    fontWeight: '600',
                  }}
                >
                  {state.events_count}
                </Text>
              </View>
            </View>
            <Text style={{ color: colors.dark.textSecondary, fontSize: typography.body.sm }}>
              Limitation de la route inconnue. Utilise les commandes une fois stationné.
            </Text>
            {state.break_reminder_due && (
              <Text accessibilityRole="text" style={{ color: colors.dark.textPrimary }}>
                Prévois une pause sur la prochaine aire adaptée.
              </Text>
            )}
            <PrimaryButton
              testID="drive-pause"
              label={state.status === 'paused' ? 'Reprendre le trajet' : 'Mettre en pause'}
              variant="secondary"
              onPress={state.status === 'paused' ? resume : pause}
              disabled={busy || moving}
            />
            <PrimaryButton
              testID="drive-stop"
              label={busy ? 'Finalisation…' : 'Arrêter le trajet'}
              onPress={handleStop}
              disabled={busy || moving}
              loading={busy && state.status === 'ending'}
            />
            <PrimaryButton
              testID="drive-cancel"
              label="Annuler ce trajet"
              variant="ghost"
              onPress={handleCancel}
              disabled={busy || moving}
            />
          </GlassCard>
        ) : (
          <GlassCard style={{ gap: fib.sm }}>
            <Text
              style={{
                color: colors.accent.primary,
                fontSize: typography.body.sm,
                fontWeight: '700',
                textTransform: 'uppercase',
              }}
            >
              Prêt à rouler
            </Text>
            {vehiclesLoading ? (
              <ActivityIndicator color={colors.accent.primary} />
            ) : vehiclesError ? (
              <View style={{ gap: fib.xs }}>
                <Text style={{ color: colors.semantic.error, fontSize: typography.body.sm }}>
                  {vehiclesError}
                </Text>
                <PrimaryButton label="Réessayer" variant="ghost" onPress={refresh} />
              </View>
            ) : vehicles.length === 0 ? (
              <View style={{ gap: fib.xs }}>
                <Text style={{ color: colors.dark.textSecondary, fontSize: typography.body.sm }}>
                  Ajoute ton premier véhicule depuis le site pour débloquer le tracking SAFE & GREEN.
                </Text>
                <PrimaryButton
                  testID="drive-add-vehicle"
                  label="Ajouter sur yana.purama.dev"
                  variant="secondary"
                  onPress={() => Linking.openURL(`${WEB_URL}/vehicles`)}
                />
              </View>
            ) : (
              <View style={{ gap: fib.xs }}>
                {vehicles.map((v) => {
                  const isSel = (selectedId ?? primary?.id) === v.id
                  return (
                    <PrimaryButton
                      key={v.id}
                      testID={`drive-vehicle-${v.id}`}
                      label={`${isSel ? '● ' : '○ '}${vehicleLabel(v)}${v.is_primary ? ' (principal)' : ''}`}
                      variant={isSel ? 'primary' : 'ghost'}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setSelectedId(v.id)
                      }}
                    />
                  )
                })}
                <View
                  style={{
                    height: 1,
                    backgroundColor: colors.dark.border,
                    marginVertical: fib.xs,
                  }}
                />
                <Text style={{ color: colors.dark.textSecondary, fontSize: typography.body.sm }}>
                  Prépare ton trajet à l’arrêt. Dès les premiers signes de fatigue, cherche un endroit sûr pour stationner.
                </Text>
                <PrimaryButton
                  testID="drive-moto-mode"
                  label="Ouvrir le mode moto"
                  variant="secondary"
                  disabled={!canStart}
                  onPress={() => { if (vehicleId) router.push({ pathname: '/moto', params: { vehicleId } }) }}
                />
                <PrimaryButton
                  testID="drive-start"
                  label={busy ? 'Démarrage…' : '▶︎ Démarrer un trajet'}
                  onPress={handleStart}
                  disabled={!canStart}
                  loading={busy && state.status === 'starting'}
                />
                {state.error ? (
                  <Text
                    style={{
                      color: colors.semantic.error,
                      fontSize: typography.body.sm,
                      marginTop: fib.xs,
                    }}
                  >
                    {state.error}
                  </Text>
                ) : null}
              </View>
            )}
          </GlassCard>
        )}

        {!isActive && <>
        <GlassCard style={{ gap: fib.xs }}>
          <Text
            style={{
              color: colors.semantic.success,
              fontSize: typography.body.sm,
              fontWeight: '700',
              textTransform: 'uppercase',
            }}
          >
            Écoconduite
          </Text>
          <Text style={{ color: colors.dark.textPrimary, fontSize: typography.body.md }}>
            Conduire doucement dépollue. YANA calcule les kg CO₂ évités via le facteur ADEME, et
            transforme 10 kg évités en un arbre réellement planté chez Tree-Nation.
          </Text>
        </GlassCard>

        <GlassCard style={{ gap: fib.xs }}>
          <Text
            style={{
              color: colors.accent.tertiary,
              fontSize: typography.body.sm,
              fontWeight: '700',
              textTransform: 'uppercase',
            }}
          >
            Ouvrir sur le web
          </Text>
          <Text
            style={{ color: colors.dark.textSecondary, fontSize: typography.body.sm }}
          >
            Carte détaillée, événements sur polyline et gestion des véhicules restent sur{' '}
            <Text style={{ color: colors.accent.secondary }}>yana.purama.dev</Text> pour l&apos;instant.
          </Text>
          <View
            style={{
              borderRadius: radii.md,
              overflow: 'hidden',
              marginTop: fib.xs,
            }}
          >
            <PrimaryButton
              testID="drive-open-web"
              label="Ouvrir sur yana.purama.dev"
              variant="ghost"
              onPress={() => {
                void Haptics.selectionAsync()
                Linking.openURL(`${WEB_URL}/drive`)
              }}
            />
          </View>
        </GlassCard>
        </>}
      </ScrollView>
    </SafeAreaView>
  )
}
