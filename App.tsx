/**
 * RaonTorrent — React Native + libtorrent4j 토렌트 다운로더
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  AppState,
  BackHandler,
  FlatList,
  Linking,
  Modal,
  PermissionsAndroid,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  ToastAndroid,
  useColorScheme,
  View,
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import Torrent from './specs/NativeTorrent';
import SettingsScreen, { AppSettings } from './src/SettingsScreen';
import TrashScreen from './src/TrashScreen';
import {
  DARK,
  LIGHT,
  Palette,
  PaletteContext,
  fmtRate,
  fmtSize,
  usePalette,
} from './src/theme';

type TState =
  | 'metadata'
  | 'checking'
  | 'downloading'
  | 'seeding'
  | 'completed'
  | 'paused'
  | 'queued'
  | 'moving'
  | 'exporting'
  | 'exported'
  | 'error';

interface TorrentItem {
  hash: string;
  name: string;
  state: TState;
  error: string;
  progress: number;
  totalSize: number;
  doneSize: number;
  downRate: number;
  upRate: number;
  peers: number;
  seeds: number;
  eta: number;
  hasMetadata: boolean;
  savePath: string;
  added: number;
  knownPeers: number;
  connectCandidates: number;
  trackers: number;
  trackersFailed: number;
  activeSeconds: number;
  location: 'incomplete' | 'final';
  isPublic: boolean;
}

interface EngineInfo {
  started: boolean;
  waitingForWifi: boolean;
  port: number;
  saveDir: string;
  publicStorage: boolean;
  sdk: number;
  dhtNodes: number;
  downRate: number;
  upRate: number;
  libtorrent: string;
}

const STATE_LABEL: Record<TState, string> = {
  metadata: '메타데이터 받는 중',
  checking: '파일 확인 중',
  downloading: '다운로드 중',
  seeding: '완료 · 시딩',
  completed: '완료',
  paused: '일시정지',
  queued: '대기',
  moving: '폴더로 이동 중',
  exporting: 'Download로 옮기는 중',
  exported: '완료 · Download 폴더',
  error: '오류',
};

function fmtEta(s: number): string {
  if (s < 0) return '—';
  if (s < 60) return `${s}초`;
  if (s < 3600) return `${Math.floor(s / 60)}분 ${s % 60}초`;
  const h = Math.floor(s / 3600);
  if (h < 48) return `${h}시간 ${Math.floor((s % 3600) / 60)}분`;
  return `${Math.floor(h / 24)}일+`;
}

function toast(msg: string) {
  if (Platform.OS === 'android') ToastAndroid.show(msg, ToastAndroid.SHORT);
}

// ------------------------------------------------------------------ app
export default function App() {
  const system = useColorScheme();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const mode = settings?.theme ?? 'system';
  const dark = mode === 'dark' || (mode === 'system' && system === 'dark');
  const palette = dark ? DARK : LIGHT;
  return (
    <PaletteContext.Provider value={palette}>
      <SafeAreaProvider>
        <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
        <Main settings={settings} setSettings={setSettings} />
      </SafeAreaProvider>
    </PaletteContext.Provider>
  );
}

/** doneSize 변화량으로 계산한 실측 속도 (최근 5초) — 엔진 표시값 교차 검증용 */
function useMeasuredRates(items: TorrentItem[]) {
  const hist = useRef<Record<string, { t: number; done: number }[]>>({});
  return useMemo(() => {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const it of items) {
      const h = (hist.current[it.hash] ??= []);
      h.push({ t: now, done: it.doneSize });
      while (h.length > 2 && now - h[0].t > 5000) h.shift();
      const first = h[0];
      const dt = (now - first.t) / 1000;
      out[it.hash] = dt >= 1 ? Math.max(0, (it.doneSize - first.done) / dt) : 0;
    }
    return out;
  }, [items]);
}

function Main({
  settings,
  setSettings,
}: {
  settings: AppSettings | null;
  setSettings: (s: AppSettings) => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<TorrentItem[]>([]);
  const [info, setInfo] = useState<EngineInfo | null>(null);
  const [magnet, setMagnet] = useState('');
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [trashCount, setTrashCount] = useState(0);
  const ready = useRef(false);
  const pendingUrls = useRef<string[]>([]);
  const measured = useMeasuredRates(items);

  const refresh = useCallback(async () => {
    try {
      const [list, inf, tr] = await Promise.all([
        Torrent.getTorrents(),
        Torrent.getInfo(),
        Torrent.listTrash(),
      ]);
      setTrashCount(JSON.parse(tr).length);
      const parsed: TorrentItem[] = JSON.parse(list);
      parsed.sort((a, b) => b.added - a.added);
      setItems(parsed);
      setInfo(JSON.parse(inf));
    } catch {
      // 엔진 시작 전에는 무시
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      setSettings(JSON.parse(await Torrent.getSettings()));
    } catch {}
  }, [setSettings]);

  const changeSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      try {
        setSettings(
          JSON.parse(await Torrent.setSettings(JSON.stringify(patch))),
        );
        refresh();
      } catch (e: any) {
        Alert.alert('설정 저장 실패', e?.message ?? String(e));
      }
    },
    [refresh, setSettings],
  );

  const addUri = useCallback(
    async (uri: string) => {
      const u = uri.trim();
      if (!u) return;
      if (!ready.current) {
        pendingUrls.current.push(u);
        return;
      }
      setBusy(true);
      try {
        const name = await Torrent.addFromUri(u);
        toast(`추가됨: ${name}`);
        setMagnet('');
        refresh();
      } catch (e: any) {
        Alert.alert('추가 실패', e?.message ?? String(e));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  // 엔진 시작 + 권한 + 외부에서 연 링크/파일 처리
  useEffect(() => {
    let alive = true;
    (async () => {
      if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
        await PermissionsAndroid.request(
          'android.permission.POST_NOTIFICATIONS' as any,
        ).catch(() => null);
      }
      try {
        await Torrent.start();
      } catch (e: any) {
        Alert.alert('엔진 시작 실패', e?.message ?? String(e));
        return;
      }
      if (!alive) return;
      ready.current = true;
      loadSettings();
      const initial = await Linking.getInitialURL();
      if (initial) pendingUrls.current.push(initial);
      const queued = pendingUrls.current.splice(0);
      for (const u of queued) await addUri(u);
      refresh();
    })();
    const sub = Linking.addEventListener('url', ({ url }) => addUri(url));
    return () => {
      alive = false;
      sub.remove();
    };
  }, [addUri, refresh, loadSettings]);

  // 화면이 켜져 있을 때 1초마다 상태 갱신
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const startPoll = () => {
      if (!timer) timer = setInterval(refresh, 1000);
    };
    const stopPoll = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    startPoll();
    const sub = AppState.addEventListener('change', st =>
      st === 'active' ? (refresh(), startPoll()) : stopPoll(),
    );
    return () => {
      stopPoll();
      sub.remove();
    };
  }, [refresh]);

  // 설정 화면에서 뒤로가기
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (showSettings) {
        setShowSettings(false);
        return true;
      }
      if (showTrash) {
        setShowTrash(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [showSettings, showTrash]);

  const pickFile = async () => {
    try {
      const uri = await Torrent.pickTorrentFile();
      if (uri) await addUri(uri);
    } catch (e: any) {
      Alert.alert('파일 선택 실패', e?.message ?? String(e));
    }
  };

  if (showSettings && settings && info) {
    return (
      <SettingsScreen
        settings={settings}
        onChange={changeSettings}
        onClose={() => setShowSettings(false)}
        saveDir={info.saveDir}
        publicStorage={info.publicStorage}
        sdk={info.sdk}
        libtorrent={info.libtorrent}
        onStorageChanged={refresh}
      />
    );
  }

  if (showTrash) {
    return (
      <TrashScreen
        onClose={() => setShowTrash(false)}
        onChanged={refresh}
        toast={toast}
      />
    );
  }

  const totalDown = items.reduce((a, t) => a + t.downRate, 0);
  const totalUp = items.reduce((a, t) => a + t.upRate, 0);
  const s = styles(p);

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <View style={s.header}>
        <View style={s.flex1}>
          <Text style={s.title}>RaonTorrent</Text>
          <Text style={s.sub}>
            ↓ {fmtRate(totalDown)} ↑ {fmtRate(totalUp)}
            {info ? `   ·   DHT ${info.dhtNodes}` : ''}
          </Text>
        </View>
        {trashCount > 0 && (
          <Pressable
            onPress={() => setShowTrash(true)}
            style={({ pressed }) => [
              s.iconBtn,
              s.trashBtn,
              pressed && s.pressed,
            ]}
            accessibilityLabel="휴지통"
          >
            <Text style={s.iconBtnText}>휴지통 {trashCount}</Text>
          </Pressable>
        )}
        <Pressable
          onPress={() => {
            loadSettings();
            refresh();
            setShowSettings(true);
          }}
          style={({ pressed }) => [s.iconBtn, pressed && s.pressed]}
          accessibilityLabel="설정"
        >
          <Text style={s.iconBtnText}>설정</Text>
        </Pressable>
      </View>

      {info?.waitingForWifi && (
        <View style={s.banner}>
          <Text style={s.bannerText}>
            Wi-Fi 연결을 기다리는 중 (설정 › Wi-Fi에서만 다운로드)
          </Text>
        </View>
      )}

      <View style={s.addBar}>
        <TextInput
          style={s.input}
          value={magnet}
          onChangeText={setMagnet}
          placeholder="magnet:?xt=urn:btih:… 붙여넣기"
          placeholderTextColor={p.sub}
          autoCapitalize="none"
          autoCorrect={false}
          onSubmitEditing={() => addUri(magnet)}
          returnKeyType="go"
        />
        <Pressable
          style={[s.btn, (!magnet || busy) && s.dim]}
          disabled={!magnet || busy}
          onPress={() => addUri(magnet)}
        >
          <Text style={s.btnText}>추가</Text>
        </Pressable>
      </View>
      <Pressable
        style={({ pressed }) => [s.fileBtn, pressed && s.pressed]}
        onPress={pickFile}
        disabled={busy}
      >
        <Text style={s.fileBtnText}>＋ .torrent 파일 열기</Text>
      </Pressable>

      <FlatList
        data={items}
        keyExtractor={t => t.hash}
        contentContainerStyle={[s.list, { paddingBottom: insets.bottom + 24 }]}
        ItemSeparatorComponent={Separator}
        ListEmptyComponent={
          <View style={s.empty}>
            <Text style={s.emptyTitle}>다운로드가 없습니다</Text>
            <Text style={s.sub}>
              .torrent 파일을 열거나 마그넷 링크를 붙여넣으세요.{'\n'}파일
              관리자나 브라우저에서 .torrent / magnet 링크를 눌러도 이 앱으로
              열립니다.
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <TorrentCard
            t={item}
            measured={measured[item.hash] ?? 0}
            onChanged={refresh}
          />
        )}
      />
    </View>
  );
}

const Separator = () => <View style={sepStyle.sep} />;
const sepStyle = StyleSheet.create({ sep: { height: 12 } });

// ------------------------------------------------------------------ card
function TorrentCard({
  t,
  measured,
  onChanged,
}: {
  t: TorrentItem;
  measured: number;
  onChanged: () => void;
}) {
  const p = usePalette();
  const s = styles(p);
  const pct = Math.max(0, Math.min(1, t.progress));
  const exported = t.state === 'exported';
  const isPaused =
    t.state === 'paused' ||
    t.state === 'completed' ||
    exported ||
    t.state === 'exporting';
  const done =
    pct >= 1 || t.state === 'seeding' || t.state === 'completed' || exported;
  const canExport =
    done &&
    !exported &&
    t.state !== 'exporting' &&
    t.state !== 'moving' &&
    !t.isPublic;
  const barColor = t.state === 'error' ? p.danger : isPaused ? p.sub : p.accent;
  const avg = t.activeSeconds > 0 ? t.doneSize / t.activeSeconds : 0;
  const stalled = !isPaused && !done && t.hasMetadata && t.peers === 0;

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e: any) {
      Alert.alert('오류', e?.message ?? String(e));
    }
    onChanged();
  };

  const exportNow = () =>
    run(async () => {
      const where = await Torrent.exportToPublic(t.hash);
      toast(`${where} 로 옮겼습니다`);
    });

  const [askRemove, setAskRemove] = useState(false);
  // '원본 파일도 삭제'는 실수 방지를 위해 창을 열 때마다 항상 해제 상태로 시작
  const [deleteFiles, setDeleteFiles] = useState(false);
  const openRemove = () => {
    setDeleteFiles(false);
    setAskRemove(true);
  };
  // Android 10 이하에서 Download로 내보낸 파일은 시스템 휴지통이 없어 바로 지워짐
  const noTrash =
    exported && Platform.OS === 'android' && Number(Platform.Version) < 30;
  const removeNow = (deleteFiles: boolean) => {
    setAskRemove(false);
    run(async () => {
      await Torrent.remove(t.hash, deleteFiles);
      toast(
        deleteFiles
          ? noTrash
            ? '파일을 삭제했습니다'
            : '휴지통으로 옮겼습니다'
          : '목록에서 지웠습니다',
      );
    });
  };

  return (
    <View style={s.card}>
      <Text style={s.name} numberOfLines={2}>
        {t.name}
      </Text>
      <View style={s.row}>
        <Text style={[s.badge, t.state === 'error' && { color: p.danger }]}>
          {stalled ? '피어 찾는 중' : STATE_LABEL[t.state] ?? t.state}
        </Text>
        <Text style={s.pct}>{(pct * 100).toFixed(1)}%</Text>
      </View>
      <View style={s.track}>
        <View
          style={[s.bar, { width: `${pct * 100}%`, backgroundColor: barColor }]}
        />
      </View>
      <Text style={s.meta}>
        {t.hasMetadata
          ? `${fmtSize(t.doneSize)} / ${fmtSize(t.totalSize)}`
          : '파일 정보를 받는 중…'}
        {!isPaused && !done ? `  ·  남은 시간 ${fmtEta(t.eta)}` : ''}
      </Text>
      {!isPaused && (
        <Text style={s.meta}>
          ↓ {fmtRate(t.downRate)} (실측 {fmtRate(measured)}) ↑{' '}
          {fmtRate(t.upRate)}
        </Text>
      )}
      {!isPaused && (
        <Text style={s.meta}>
          연결 피어 {t.peers} (시드 {t.seeds}) · 알려진 피어 {t.knownPeers}
          {t.trackers > 0
            ? ` · 트래커 ${t.trackers - t.trackersFailed}/${t.trackers} 응답`
            : ''}
        </Text>
      )}
      {avg > 0 && <Text style={s.meta}>평균 속도 {fmtRate(avg)}</Text>}
      {t.location === 'incomplete' && !done && (
        <Text style={s.meta} numberOfLines={1}>
          완료 후 이동: {t.savePath.replace(/^\/storage\/emulated\/0\//, '')}
        </Text>
      )}
      {exported && (
        <Text style={s.meta} numberOfLines={2}>
          저장 위치: {t.savePath}
        </Text>
      )}
      {canExport && (
        <Text style={s.meta} numberOfLines={1}>
          앱 전용 폴더에 있음 (파일 앱에서 안 보임)
        </Text>
      )}
      {!!t.error && (
        <Text style={[s.meta, { color: p.danger }]}>{t.error}</Text>
      )}

      <View style={s.actions}>
        {t.hasMetadata && pct > 0 && (
          <Pressable
            style={s.smallBtn}
            onPress={() => run(() => Torrent.openFile(t.hash))}
          >
            <Text style={s.smallBtnText}>열기</Text>
          </Pressable>
        )}
        {canExport && (
          <Pressable style={s.smallBtn} onPress={exportNow}>
            <Text style={[s.smallBtnText, { color: p.accent }]}>
              Download로 옮기기
            </Text>
          </Pressable>
        )}
        {!exported && t.state !== 'exporting' && (
          <Pressable
            style={s.smallBtn}
            onPress={() =>
              run(() =>
                isPaused ? Torrent.resume(t.hash) : Torrent.pause(t.hash),
              )
            }
          >
            <Text style={s.smallBtnText}>{isPaused ? '재개' : '일시정지'}</Text>
          </Pressable>
        )}
        <Pressable style={s.smallBtn} onPress={openRemove}>
          <Text style={[s.smallBtnText, { color: p.danger }]}>삭제</Text>
        </Pressable>
      </View>

      <Modal
        visible={askRemove}
        transparent
        animationType="fade"
        onRequestClose={() => setAskRemove(false)}
      >
        <Pressable style={s.backdrop} onPress={() => setAskRemove(false)}>
          <Pressable style={s.dialog} onPress={() => {}}>
            <Text style={s.dialogTitle}>삭제</Text>
            <Text style={s.meta} numberOfLines={3}>
              {t.name}
            </Text>
            <Pressable
              style={s.checkRow}
              onPress={() => setDeleteFiles(v => !v)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: deleteFiles }}
              hitSlop={6}
            >
              <View style={[s.checkBox, deleteFiles && s.checkBoxOn]}>
                {deleteFiles && <Text style={s.checkMark}>✓</Text>}
              </View>
              <View style={s.flex1}>
                <Text style={s.dlgBtnText}>원본 파일도 삭제</Text>
                <Text style={s.dlgBtnSub}>
                  {!deleteFiles
                    ? '체크하지 않으면 목록에서만 지우고 파일은 그대로 남습니다'
                    : noTrash
                    ? '파일을 바로 지웁니다. 되돌릴 수 없습니다'
                    : '파일을 휴지통으로 옮깁니다 (30일 안에 되살릴 수 있음)'}
                </Text>
              </View>
            </Pressable>
            <View style={s.dlgActions}>
              <Pressable
                style={({ pressed }) => [s.dlgAction, pressed && s.pressed]}
                onPress={() => setAskRemove(false)}
              >
                <Text style={s.dlgBtnText}>취소</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  s.dlgAction,
                  deleteFiles ? s.dlgActionDanger : s.dlgActionPrimary,
                  pressed && s.pressed,
                ]}
                onPress={() => removeNow(deleteFiles)}
              >
                <Text
                  style={[
                    s.dlgBtnText,
                    { color: deleteFiles ? '#ffffff' : p.accentText },
                  ]}
                >
                  {deleteFiles ? '파일까지 삭제' : '목록에서 삭제'}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

// ------------------------------------------------------------------ styles
const styles = (p: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: p.bg },
    flex1: { flex: 1 },
    pressed: { opacity: 0.6 },
    dim: { opacity: 0.5 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    title: { fontSize: 22, fontWeight: '700', color: p.text },
    sub: { fontSize: 13, color: p.sub, lineHeight: 19 },
    iconBtn: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: p.line,
      backgroundColor: p.card,
    },
    iconBtnText: { color: p.text, fontSize: 14, fontWeight: '600' },
    trashBtn: { marginRight: 8 },
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.55)',
      justifyContent: 'center',
      padding: 24,
    },
    dialog: { borderRadius: 16, backgroundColor: p.card, padding: 18, gap: 10 },
    dialogTitle: { fontSize: 17, fontWeight: '700', color: p.text },
    dlgBtnText: { fontSize: 15, fontWeight: '600', color: p.text },
    dlgBtnSub: { fontSize: 12.5, color: p.sub, marginTop: 2 },
    checkRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 12,
      paddingVertical: 10,
    },
    checkBox: {
      width: 22,
      height: 22,
      marginTop: 1,
      borderRadius: 5,
      borderWidth: 2,
      borderColor: p.sub,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkBoxOn: { backgroundColor: p.danger, borderColor: p.danger },
    checkMark: { color: '#ffffff', fontSize: 14, fontWeight: '800', lineHeight: 16 },
    dlgActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: 10,
      marginTop: 6,
    },
    dlgAction: {
      paddingHorizontal: 18,
      paddingVertical: 11,
      borderRadius: 10,
      backgroundColor: p.track,
    },
    dlgActionPrimary: { backgroundColor: p.accent },
    dlgActionDanger: { backgroundColor: p.danger },
    banner: {
      marginHorizontal: 16,
      marginBottom: 10,
      padding: 10,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: p.warn,
    },
    bannerText: { color: p.warn, fontSize: 13, fontWeight: '600' },
    addBar: { flexDirection: 'row', gap: 8, paddingHorizontal: 16 },
    input: {
      flex: 1,
      height: 46,
      borderRadius: 12,
      paddingHorizontal: 14,
      backgroundColor: p.input,
      borderWidth: 1,
      borderColor: p.line,
      color: p.text,
      fontSize: 14,
    },
    btn: {
      height: 46,
      paddingHorizontal: 18,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: p.accent,
    },
    btnText: { color: p.accentText, fontWeight: '700', fontSize: 15 },
    fileBtn: {
      marginHorizontal: 16,
      marginTop: 10,
      height: 48,
      borderRadius: 12,
      borderWidth: 1.5,
      borderColor: p.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fileBtnText: { color: p.accent, fontWeight: '700', fontSize: 15 },
    list: { padding: 16 },
    empty: {
      alignItems: 'center',
      paddingTop: 60,
      paddingHorizontal: 24,
      gap: 8,
    },
    emptyTitle: { fontSize: 17, fontWeight: '700', color: p.text },
    card: {
      padding: 14,
      borderRadius: 14,
      backgroundColor: p.card,
      borderWidth: 1,
      borderColor: p.line,
    },
    name: { fontSize: 15, fontWeight: '600', color: p.text, marginBottom: 8 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    actions: {
      flexDirection: 'row',
      marginTop: 10,
      gap: 8,
      justifyContent: 'flex-end',
    },
    badge: { fontSize: 13, fontWeight: '600', color: p.accent },
    pct: {
      fontSize: 13,
      fontWeight: '600',
      color: p.text,
      fontVariant: ['tabular-nums'],
    },
    track: {
      height: 8,
      borderRadius: 4,
      backgroundColor: p.track,
      overflow: 'hidden',
      marginTop: 6,
      marginBottom: 8,
    },
    bar: { height: 8, borderRadius: 4 },
    meta: {
      fontSize: 12.5,
      color: p.sub,
      lineHeight: 19,
      fontVariant: ['tabular-nums'],
    },
    smallBtn: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: p.track,
    },
    smallBtnText: { fontSize: 13.5, fontWeight: '600', color: p.text },
  });
