# Desktop Cat

Kucing pixel-art (gaya Stardew Valley) yang hidup di desktop: bereaksi pada kursor, berdiri di atas
taskbar dan tepi jendela, bisa diberi makan, dan punya mood.

Ada dua aplikasi:

| Folder | Status |
|---|---|
| `tauri-app/` | **Versi utama.** Tauri 2 + Rust, jendela kecil yang mengikuti kucing. |
| `app/` | Versi Electron pertama (v1, jendela layar penuh). Dibekukan; hanya dipakai sebagai sumber sprite. |

## Menjalankan (Tauri)
```powershell
cd tauri-app
npm install        # sekali saja
npm run dev        # sync sprite lalu jalankan
npm run build      # exe + installer di src-tauri\target\release
```
Keluar lewat ikon kucing di system tray.

## Interaksi
| Aksi | Reaksi |
|---|---|
| Gerakkan kursor cepat di dekat kucing | `!`, berlari, merunduk, lalu menerkam |
| Klik kucing | Dielus: hati melayang + suara |
| Gosok kursor di tubuhnya (tanpa klik) | Ikut dielus |
| Klik dua kali | Memberi makan (ikan jatuh, kucing menghampiri dan makan) |
| Klik-tahan lalu seret, lepas | Diangkat; lepas = jatuh (ada efek lemparan) |
| Taskbar auto-hide muncul | Kaget, lalu melompat ke atas taskbar; turun lagi saat taskbar hilang |
| Jendela aplikasi | Bisa melompat ke tepi atas jendela, ikut bergerak bila jendela digeser, jatuh bila ditutup |
| Aplikasi layar penuh | Kucing disembunyikan otomatis |
| Lapar (>= 70%) | Mengeong dengan gelembung ikan |

Mood tersimpan: **lapar** naik terus, **senang** naik saat dielus/diberi makan/bermain, **energi** turun saat
aktif dan pulih saat tidur. Energi rendah atau malam hari membuatnya cepat tidur; pagi hari ia meregang.

Menu tray: statistik, beri makan, panggil kucing, tidurkan/bangunkan, mainan (bola benang, kejar kursor
terus), suara, ganti kucing, ukuran, sembunyikan, mulai bersama Windows.

## Ganti kucing dengan foto sendiri
Menu tray → **Ganti kucing...**

1. Siapkan gambar pixel-art berlatar magenta polos (`#FF00FF`), kucing tampak samping menghadap kanan, satu pose per gambar.
2. **Pilih beberapa foto sekaligus** (nama file seperti di folder `Photo/` dikenali otomatis) atau klik kotak per pose.
3. **Proses & pratinjau**. Kalau ada pose yang kebesaran/kekecilan, atur *Ukuran* lalu proses lagi.
4. **Pakai kucing ini**. Tombol **Kucing bawaan** mengembalikan kucing asli.

Hanya foto duduk yang wajib; pose yang kosong memakai pose terdekat (tanpa foto jalan, kucing meluncur).
Hasilnya disimpan di `%APPDATA%\com.local.desktopcat\custom_cat.json`; foto asli tidak disalin.
Pemrosesan ada di `tauri-app/src/renderer/pipeline.js` (versi JavaScript dari `tools/process_sprites.py`).

## Struktur
```
Photo/                       gambar mentah hasil generate AI (background magenta)
tools/process_sprites.py     Photo -> sprite bersih + manifest (deteksi grid, hapus background, palet)
tauri-app/
  src-tauri/src/main.rs      jendela pengikut, tray, pengaturan, polling kursor
  src-tauri/src/world.rs     Win32: daftar jendela, taskbar, layar penuh, tombol mouse
  src/renderer/cat.js        seluruh perilaku kucing (koordinat global, fisika, mood, suara)
  src/renderer/bridge.js     jembatan ke API Tauri
  src/assets/sprites/        disalin dari app/assets/sprites oleh `npm run sync`
```

## Mengganti / menambah sprite
1. Taruh PNG/JPEG baru di `Photo/` dan daftarkan di `SPRITES` pada `tools/process_sprites.py`.
2. `python tools/process_sprites.py --preview --colors 40` (lihat `app/assets/preview.png`).
3. `npm run sync` di `tauri-app`, lalu jalankan ulang.

Sprite opsional `startle` (kucing kaget; punggung melengkung, bulu mengembang) dipakai otomatis jika ada;
tanpa itu kucing memakai pose merunduk. Nama file yang diharapkan: `Photo/Startled.jpeg`.

## Pengujian
Jalankan build debug dengan port debug WebView2 lalu kendalikan lewat CDP:
```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
.\tauri-app\src-tauri\target\debug\desktop-cat.exe
```
`window.__cat` di halaman mengekspos state kucing, daftar platform, dan fungsi uji.
