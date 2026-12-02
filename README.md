# NetworkSim

Emulator jaringan industri (mirip GNS3) dengan fokus **PRP/HSR (IEC 62439-3)**, VLAN, dan packet capture mirip Wireshark.
Perangkat bergaya Hirschmann (RSP/HiOS) dan Modicon (M580, Redundancy Switch).

## Arsitektur

```
GUI (Electron + React)  ──HTTP/WebSocket :7070──►  agent (Node.js, root, di Linux)
                                                    ├─ node   = network namespace
                                                    ├─ kabel  = veth pair (cut = link down, netem = delay/loss)
                                                    ├─ PRP/HSR = modul kernel `hsr` (DANP, DANH, HSR RedBox)
                                                    ├─ PRP RedBox = agent/lre/prp_redbox.py (userspace LRE)
                                                    ├─ switch = Linux bridge VLAN-aware + CLI HiOS-style
                                                    └─ capture = tcpdump → pcap stream
```

Linux backend: **macOS** → VM Lima `netsim` (Ubuntu 26.04), **Windows** → distro WSL2 `NetworkSim`.
Keduanya dibuat otomatis saat aplikasi pertama kali dijalankan.

## Menjalankan (development, macOS)

```sh
brew install lima               # sekali saja
cd agent && npm install
cd ../app && npm install
npm start                       # build GUI + buka Electron; VM & backend dinyalakan otomatis
```

Self-test emulator (di dalam VM):
```sh
limactl shell netsim -- sh -c 'cd /Users/$USER/Documents/NetworkSim/agent && sudo NETSIM_PREFIX=ntst NETSIM_VETH=vt node test/selftest.js && sudo NETSIM_PREFIX=ntst NETSIM_VETH=vt node test/selftest2.js'
```

## Build installer

```sh
cd app
npm run dist:mac     # release/mac-arm64/NetworkSim.app
npm run dist:win     # release/NetworkSim Setup x.y.z.exe
```

## Status fitur

| Fitur | Status |
|---|---|
| DANP (PRP), DANH (HSR), HSR ring | ✅ kernel |
| HSR RedBox (SAN di interlink) | ✅ kernel ≥ 6.11 |
| PRP RedBox | ✅ userspace (`prp_redbox.py`) |
| VLAN 802.1Q (PVID, tagged), MAC table | ✅ |
| CLI HiOS-style (`enable`, `vlan database`, `show prp/hsr`, …) | ✅ |
| DAN/VDAN table, Proxy node table, statistik | ✅ |
| Cut cable, delay/loss | ✅ |
| Capture live + dissector HSR/PRP/supervision + filter + export .pcap / buka di Wireshark | ✅ |
| HSR modeu, coupling HSR↔PRP (hsrredboxprpa/b), QuadBox | ⏳ belum |
| RSTP (bridge STP), MRP manager/client (`mrp.py`, recovery 200/500 ms) | ✅ |
| LLDP, port mirroring, IGMP snooping, jumlah port dinamis | ✅ |
| GOOSE / SV 9-2LE / Modbus TCP (`proto/ied.py`), PTP ptp4l (GM/slave, DAN: port A/B) | ✅ |
| 26 template perangkat siap pakai: IED relay PRP/HSR, Merging Unit, Bay Controller, RTU/Gateway, GPS Clock, SCADA, M580, eX80 RIO, RSP PRP/HSR RedBox, BOBCAT MRM/MRC, GREYHOUND, dll. | ✅ |
| IEC 61850 MMS server/client (`proto/mms.py`, TCP 102: TPKT/COTP/Session/Presentation/ACSE/MMS; read, browse, direct operate) + dissector MMS | ✅ |
| Subnet mask bebas (/0–/32, dotted mask) | ✅ |
| Validasi topologi (loop tanpa STP/MRP, LAN A/B PRP tertukar/tergabung, port HSR salah, MRP tanpa MRM, IP duplikat, gateway salah, VLAN, PTP, target client) | ✅ |
| Alarm runtime (broadcast storm/loop, MAC flapping, LAN PRP hilang, ring HSR/MRP terbuka, GOOSE TAL, MMS/Modbus gagal, PTP, trip) | ✅ |
| Windows (WSL2): semua fitur kecuali DANP/DANH/HSR RedBox — kernel WSL2 standar Microsoft dibuat tanpa `CONFIG_HSR` | ⚠️ |

## Windows

Tidak perlu memasang Linux secara manual. Yang dibutuhkan hanya WSL2 aktif (sekali saja):
buka PowerShell **as Administrator** → `wsl --install` → restart. Saat NetworkSim pertama kali
dijalankan, aplikasi membuat distro WSL2 sendiri bernama `NetworkSim` (mengunduh root filesystem
Ubuntu ±350 MB dan memasang paket yang dibutuhkan), lalu menjalankan backend di sana secara otomatis.
Distro Ubuntu lain milik pengguna tidak disentuh.

Batasan: kernel WSL2 bawaan Microsoft tidak berisi modul `hsr`, sehingga node DANP/DANH dan HSR RedBox
tidak bisa jalan di Windows (aplikasi menampilkan error validasi bila topologi memakainya). PRP RedBox
(userspace), switch, VLAN, RSTP, MRP, GOOSE/SV, MMS, Modbus, PTP, LLDP, capture, dan alarm tetap jalan.

Spesifikasi perangkat: [docs/device-models.md](docs/device-models.md).
