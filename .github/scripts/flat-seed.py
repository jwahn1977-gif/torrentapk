"""폴더 없이 저장 테스트용: 작은 토렌트를 만들어 호스트에서 시딩하고 마그넷을 출력한다."""
import os, sys, time
import libtorrent as lt

root, out = sys.argv[1], sys.argv[2]
MB = 1 << 20
SETS = {
    "FlatMovie": {"movie.mkv": 8 * MB, "movie.srt": 2000, "Subs/en.srt": 3000},
    "FlatSameName": {"movie.mkv": 6 * MB},
    "SeriesKeep": {"e01.mkv": 4 * MB, "e02.mkv": 4 * MB},
    "FlatPerm": {"perm.mkv": 8 * MB, "perm.srt": 2000},
    "SeriesPerm": {"p01.mkv": 4 * MB, "p02.mkv": 4 * MB},
}
ses = lt.session({"listen_interfaces": "0.0.0.0:16881", "enable_dht": False, "enable_lsd": False,
                  "enable_upnp": False, "enable_natpmp": False,
                  "allow_multiple_connections_per_ip": True})
for name, files in SETS.items():
    for rel, size in files.items():
        path = os.path.join(root, name, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(os.urandom(size))
    fs = lt.file_storage()
    lt.add_files(fs, os.path.join(root, name))
    ct = lt.create_torrent(fs, flags=lt.create_torrent.v1_only)
    lt.set_piece_hashes(ct, root)
    ti = lt.torrent_info(ct.generate())
    ses.add_torrent({"ti": ti, "save_path": root})
    with open(os.path.join(out, name + ".magnet"), "w") as f:
        f.write(f"magnet:?xt=urn:btih:{ti.info_hash()}&dn={name}&x.pe=10.0.2.2:16881")
open(os.path.join(out, "ready"), "w").close()
while True:
    time.sleep(5)
