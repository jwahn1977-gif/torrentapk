#!/usr/bin/env bash
# Android 에뮬레이터에서 실제 다운로드 측정 (합법 공개 토렌트: Debian netinst)
set -x
OUT="$GITHUB_WORKSPACE/test-results"
mkdir -p "$OUT"
APK=$(ls "$GITHUB_WORKSPACE"/apk/*.apk | head -1)

adb install -r -g "$APK"
adb shell pm grant com.raontorrent android.permission.POST_NOTIFICATIONS || true
# 설치 직후 시스템이 앱 저장소를 재마운트하며 프로세스를 정리하므로 안정될 때까지 대기
sleep 30
adb logcat -G 16M || true
adb logcat -c

# 1) 트래커 없는 마그넷 → DHT + 자동 공개 트래커만으로 피어를 찾는지
MAGNET=$(python3 "$GITHUB_WORKSPACE/.github/scripts/magnet.py" /tmp/test.torrent notrackers)
echo "$MAGNET" > "$OUT/magnet.txt"
adb shell am start -W -a android.intent.action.VIEW -d "'$MAGNET'" com.raontorrent
sleep 30
adb exec-out screencap -p > "$OUT/screen-30s.png"
for i in $(seq 1 16); do
  sleep 25
  # 혹시 프로세스가 정리되면 다시 띄움 (목록은 자동 복원)
  adb shell pidof com.raontorrent >/dev/null || adb shell am start -W com.raontorrent/.MainActivity
done
adb exec-out screencap -p > "$OUT/screen-end.png"
# 완료 후 이동 확인
adb shell ls -la /storage/emulated/0/Android/data/com.raontorrent/files/Download/RaonTorrent/ > "$OUT/final-dir.txt" 2>&1 || true

# 2) 폴더 없이 파일만 저장: 호스트가 시딩하는 작은 토렌트로 확인
mkdir -p /tmp/flat/data /tmp/flat/out
sudo apt-get update -qq; sudo apt-get install -y -qq python3-libtorrent
/usr/bin/python3 "$GITHUB_WORKSPACE/.github/scripts/flat-seed.py" /tmp/flat/data /tmp/flat/out > "$OUT/seed.txt" 2>&1 &
SEED=$!
for i in $(seq 1 20); do [ -f /tmp/flat/out/ready ] && break; sleep 1; done
add() { adb shell am start -W -a android.intent.action.VIEW -d "'$(cat /tmp/flat/out/$1.magnet)'" com.raontorrent; sleep "$2"; }
add FlatMovie 40
add FlatSameName 30
add SeriesKeep 30
adb exec-out screencap -p > "$OUT/screen-flat.png"
# '모든 파일 접근' 허용 상태
adb shell appops set --uid com.raontorrent MANAGE_EXTERNAL_STORAGE allow
sleep 5
add FlatPerm 40
add SeriesPerm 30
adb shell "cd /storage/emulated/0/Download && find . -type f -exec ls -l {} +" > "$OUT/flat-files.txt" 2>&1 || true
cat "$OUT/flat-files.txt"
(cd /tmp/flat/data && find . -type f -exec md5sum {} +) > "$OUT/flat-md5-host.txt"
adb shell "cd /storage/emulated/0/Download && find . -type f -exec md5sum {} +" > "$OUT/flat-md5-device.txt" 2>&1 || true
kill $SEED || true

adb logcat -d -s RaonTorrentStats:I RaonTorrent:* ReactNativeJS:* AndroidRuntime:E > "$OUT/logcat.txt" || true
adb logcat -d > "$OUT/logcat-full.txt" || true
grep RaonTorrentStats "$OUT/logcat-full.txt" | tail -40
grep -E "moving|moved|move failed|has died" "$OUT/logcat-full.txt" | grep -i raon > "$OUT/events.txt" || true
cat "$OUT/events.txt"
exit 0
