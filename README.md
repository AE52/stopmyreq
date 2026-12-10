# StopMyReq

A small desktop app for macOS and Windows that stops requests from your open Chrome windows with one key.
No Chrome restart, no extension. It also works as a simple intercepting proxy, a bit like Burp.

[Türkçe](#türkçe)

![StopMyReq](docs/screenshot.png)

## Download

Get the latest build from [Releases](https://github.com/AE52/stopmyreq/releases):

| | Apple Silicon / ARM | Intel / x64 |
|---|---|---|
| macOS | `StopMyReq-x.y.z-mac-arm64.zip` | `StopMyReq-x.y.z-mac-x64.zip` |
| Windows | `StopMyReq-Setup-x.y.z-arm64.exe` | `StopMyReq-Setup-x.y.z-x64.exe` |

The builds are signed with a self-signed certificate, not an Apple or Microsoft one, so the OS will still warn you the first time:

- **macOS:** right-click the app and choose **Open**, or allow it in System Settings → Privacy & Security.
  If it says the app is damaged, run `xattr -cr /Applications/StopMyReq.app`.
- **Windows:** SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.

`StopMyReq-signing.cer` in each release is the public certificate, if you want to check the signature.

## Run from source

```sh
cd app
npm install
npm start
```

## How it works

- On start it points the system proxy at `127.0.0.1:8899`. Open Chrome windows pick it up right away.
- On quit the old proxy settings are put back. If the app crashes, they are put back on the next start.
- To see HTTPS content, open **Settings** and click **Trust certificate**. Without it the kill switch still works, history only shows host names.

## Features

- **Kill switch** (`Cmd+Shift+9` / `Ctrl+Shift+9`, works while Chrome is in front): blocks new requests, closes open connections and drops queued ones. It can also pause Chrome's network process so open WebSockets stop too.
- **Intercept**: hold requests (and responses if you want), edit the raw text, then forward or drop.
- **History**: requests and decoded responses with the process they came from. Filter by text or status, move with the arrow keys.
- **Repeater**: edit a request and send it again.
- **Chrome only**: traffic from other apps passes through untouched.

## Known limits

- Connections opened before the app started do not go through the proxy. The "pause network process" option stops those too.
- If Chrome skips the system proxy (`--proxy-server`, a proxy extension or a company policy), nothing reaches the app.

## Building

```sh
cd app
npm run dist:mac   # zip for arm64 and x64
npm run dist:win   # NSIS installer for x64 and arm64
```

To sign, point these at a `.p12` file (a self-signed code signing certificate works):

- macOS: `SMR_SIGN_P12`, `SMR_SIGN_PASS`
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`

Without them the Mac app gets an ad-hoc signature and the Windows build is unsigned.

## Türkçe

Açık Chrome pencerelerindeki istekleri tek tuşla durduran küçük bir macOS ve Windows uygulaması.
Chrome'u yeniden başlatmak ya da eklenti kurmak gerekmez. Burp benzeri basit bir intercept proxy olarak da kullanılabilir.

**Kurulum:** [Releases](https://github.com/AE52/stopmyreq/releases) sayfasından sistemine uygun dosyayı indir. Mac için `mac-arm64` ya da `mac-x64` zip'ini, Windows için `Setup-x64` ya da `Setup-arm64` kurulum dosyasını seç.
Uygulama kendinden imzalı bir sertifikayla imzalı, bu yüzden ilk açılışta uyarı çıkar:

- **macOS:** Uygulamaya sağ tıklayıp **Aç**'ı seç. "Hasarlı" uyarısı alırsan `xattr -cr /Applications/StopMyReq.app` komutunu çalıştır.
- **Windows:** SmartScreen uyarısında **Ek bilgi → Yine de çalıştır**'a tıkla.

**Kaynaktan çalıştırma:** `cd app && npm install && npm start`

- Açılınca sistem proxy'sini `127.0.0.1:8899` yapar, kapanınca eski ayarları geri yükler.
- **Kill switch** (`Cmd+Shift+9` / `Ctrl+Shift+9`): Chrome'dan gelen tüm istekleri keser. İstersen Chrome'un ağ sürecini de dondurur.
- **Intercept**, **History** ve **Repeater** sekmeleriyle istekleri tutabilir, düzenleyip tekrar gönderebilirsin.
- HTTPS içeriğini görmek için **Settings → Trust certificate**.
- Uygulama açılmadan önce kurulmuş bağlantılar proxy'den geçmez; "pause network process" seçeneği bunları da durdurur.

## License

MIT
