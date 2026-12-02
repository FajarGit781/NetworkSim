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
| Windows: kernel WSL2 dengan modul `hsr` | ⚠️ belum diverifikasi |

Spesifikasi perangkat: [docs/device-models.md](docs/device-models.md).
