# Model Perangkat — NetworkSim

Ringkasan fitur perangkat industri yang akan ditiru oleh emulator. Disusun dari
dokumentasi publik vendor (lihat **Sumber**). Ini ringkasan/parafrase untuk
keperluan desain, bukan salinan manual.

> Catatan merek: di aplikasi, perangkat ditampilkan sebagai *profil* bergaya
> vendor (mis. "HiOS-style RSP", "Modicon-style Redundancy Switch"). Logo dan
> firmware asli tidak dipakai.

---

## 1. Profil "Hirschmann RSP / HiOS" (switch + RedBox PRP/HSR)

### Port & antarmuka
- Port fisik bernama `1/1`, `1/2`, … (`slot/port`).
- Saat PRP aktif: port `1/1` + `1/2` digabung menjadi antarmuka logis `prp/1`
  (port A = 1/1, port B = 1/2). VLAN, rate limit, MAC filter dikonfigurasi di `prp/1`.
- Saat HSR aktif: port `1/1` + `1/2` menjadi `hsr/1`.
- MRP dan Spanning Tree **tidak boleh** jalan di port yang sama dengan PRP/HSR.

### CLI (HiOS)
| Mode | Prompt | Masuk dengan |
|---|---|---|
| User Exec | `(RSP) >` | login |
| Privileged Exec | `(RSP) #` | `enable` |
| Global Config | `(RSP) (Config)#` | `configure` |
| Interface Range | `(RSP) (Interface 1/3)#` | `interface 1/3` |
| VLAN Database | `(RSP) (Vlan)#` | `vlan database` |

Perintah utama:
- `vlan add <id>` / `vlan delete <id>` / `name <id> <nama>` — mode VLAN Database
- `vlan participation include|exclude|auto <id>` — mode Interface
- `vlan tagging <id>` / `no vlan tagging <id>` — mode Interface
- `vlan pvid <id>` — mode Interface
- `vlan acceptframe all|vlanonly|untaggedonly` — mode Interface
- `vlan ingressfilter` — mode Interface
- `show vlan brief` / `show vlan id <id>` / `show vlan port [<port>]`
- `network parms <ip> <mask> [<gateway>]` — Privileged Exec
- `network management vlan <id>` — VLAN manajemen
- `save profile` / `copy config running-config nvm`
- `show mac-addr-table`, `show port all`, `show interface …`
- PRP/HSR/MRP — lihat bawah (`prp …`, `hsr …`, `mrp domain modify …`)

### PRP (IEC 62439-3 PRP)
Parameter konfigurasi:
- Operation: On/Off (default Off)
- Port A admin state, Port B admin state: On/Off (default On)
- Supervision receiver — evaluate supervision packets: on/off (default on)
- Supervision sender — active (default on), send VDAN packets (default on)
- MTU: 1518–1530 (default 1518)
- Speed: 100 Mbit/s (default) / 1 Gbit/s

Tabel & statistik:
- **DAN/VDAN Table**: Index, MAC address, Last seen A, Last seen B,
  Remote node type (`redboxp`, `vdanp`). Jika Last-seen A terus naik
  sedangkan B tidak → LAN B putus (dan sebaliknya).
- **Proxy Node Table** (RedBox): Index 1..128, MAC address. Maks 128 host di
  belakang RedBox; lebih dari itu frame di-drop.
- **Statistics**: counter MIB LRE per kolom Port A / Port B / Interlink / CPU
  (frames tx/rx, errors wrong LAN, duplicate discarded, unique, dll.). Tombol Reset.

### HSR (IEC 62439-3 HSR)
Parameter konfigurasi:
- Operation, Port A/B admin state, supervision receiver/sender (Send VDAN
  default **off** di HSR)
- **HSR mode**: `modeh` (default — unicast ke node proxy diambil dari ring),
  `modeu` (unicast tetap diteruskan mengelilingi ring, dibuang saat kembali ke
  sumber). Standar juga punya `moden`, `modet`, `modem`.
- **Switching node type**: `hsrredboxsan` (default, SAN di interlink),
  `hsrredboxprpa`, `hsrredboxprpb` (coupling HSR↔PRP LAN A/B)
- **RedBox identity**: `id1a`, `id1b` … `id7a`, `id7b` (maks 7 jaringan PRP
  per ring HSR). Mode PRP-A/B butuh MTU dinaikkan.
- Batas desain: ≤ 50 node per ring, total bandwidth injeksi < 84 %.

Tabel: DAN/VDAN Table (`redboxh`, `vdanh`), Proxy Node Table (1..128),
Statistics (sama seperti PRP).

### Fitur L2 lain yang akan ditiru
- VLAN 802.1Q (PVID, tagged/untagged, acceptable frame, ingress filter)
- MAC address table (learning, aging, static)
- RSTP, MRP (ring manager/client, recovery delay 200/500 ms)
- Port mirroring (untuk capture "seperti di lapangan")
- Rate limiter, port enable/disable, link status/LED
- Supervision frame (EtherType `0x88FB`, multicast `01:15:4E:00:01:XX`)

---

## 2. Profil "Modicon Redundancy Switch" (Schneider, mis. MCSESR043F23F0 / MCSESR043F2LM0)
- Perangkat redundansi untuk arsitektur high-availability Modicon M580.
- Fitur yang disebut di listing produk: **PRP** (RedBox, recovery 0 ms), **RSTP**, **MRP**.
- Varian: 4 port tembaga; atau 2 tembaga + 2 SFP; varian *coated* untuk lingkungan keras.
- Dukungan HSR **belum terkonfirmasi** dari sumber publik → di emulator hanya PRP RedBox.
- Arsitektur khas: 2× CPU M580 redundant + drop RIO (BMECRA31310) + 2 managed
  switch + 2 redundancy switch PRP.
- Lini lama ConneXium (TCSESM…): managed switch dengan RSTP, ring redundancy,
  ring coupling (maks 50 switch per ring) — **tanpa** PRP/HSR.

Perangkat ujung yang akan dibuat sebagai template node:
- PLC "M580-style" (SAN atau DANP lewat RedBox), Remote I/O drop, HMI/SCADA PC.

---

## 3. Pemetaan ke emulasi Linux

| Fitur perangkat | Implementasi di emulator |
|---|---|
| Port fisik | veth di network namespace node |
| PRP (DANP) | `ip link add prp0 type hsr slave1 eth1 slave2 eth2 proto 1` |
| HSR (DANH) | `ip link add hsr0 type hsr slave1 eth1 slave2 eth2 version 1` |
| HSR RedBox (SAN) | `… type hsr … interlink eth3` (kernel ≥ 6.11) |
| PRP RedBox | kernel belum mendukung → bridge + PRP LRE di userspace (TODO) |
| HSR mode `modeu` / PRP-A/B coupling | belum ada di kernel → TODO / disimulasikan |
| Switching / VLAN | Linux bridge `vlan_filtering 1` + `bridge vlan` |
| MAC table | `bridge fdb` |
| RSTP | `mstpd` di namespace |
| MRP | `mrpd` / kernel MRP (`bridge mrp`) |
| DAN/VDAN & Proxy Node table | `ip -d` / netlink HSR node list (`hsr` genetlink) |
| Statistik | counter interface + netlink HSR |
| CLI HiOS-style | parser CLI kita sendiri → menerjemahkan ke perintah Linux |

---

## Sumber
- Hirschmann HiOS-2E Reference Manual GUI, Release 7.1 (11/2019) — bab 5.7 VLAN, 5.8.2 PRP, 5.8.3 HSR:
  https://catalog.belden.com/prodimgs/AllAssets-approved/std.lang.all/38/74/313874.pdf
- Hirschmann HiOS-2E EES Reference Manual CLI, Release 4.0 (07/2014):
  https://rspsupply.com/images/downloads/Hirschmann/9/Hirschmann%20942050001/Hirschmann%20942050001%20Reference%20Manual%20CLI.pdf
- Hirschmann HiOS-3S RSP CLI (RedBox type HSR-SAN / PRP-A / PRP-B):
  https://www.manualslib.de/manual/445718/Hirschmann-Hios-3S-Rsp.html?page=1230
- Schneider Modicon Redundancy Switch MCSESR043F2LM0:
  https://www.se.com/us/en/product/MCSESR043F2LM0
- Schneider Modicon M580 redundant I/O network architectures:
  https://community.se.com/t5/Industrial-Automation-Knowledge/Modicon-M580-Redundant-I-O-Network-High-Availability/ta-p/504843
- Westermo WeOS HSR/PRP HowTo (pembanding tipe RedBox):
  https://docs.westermo.com/weos/weos-5/HowTo/HSR_PRP.html
