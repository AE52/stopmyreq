# StopMyReq

A small macOS app that stops requests from your open Chrome windows with one key.
No Chrome restart, no extension. It also works as a simple intercepting proxy, a bit like Burp.

[Türkçe](#türkçe)

![StopMyReq](docs/screenshot.png)

## Download

Get the zip for your Mac (Apple Silicon: `arm64`, Intel: `x64`) from [Releases](https://github.com/AE52/stopmyreq/releases).

The app is not signed. If macOS says it is damaged, run:

```sh
xattr -cr /Applications/StopMyReq.app
```

## Run from source

```sh
cd app
npm install
npm start
```

## How it works

- On start it sets the macOS system proxy to `127.0.0.1:8899`. Open Chrome windows pick it up right away.
- On quit the old proxy settings are put back. If the app crashes, they are put back on the next start.
- To see HTTPS content, go to **Ayarlar** (Settings) and trust the local CA. Without it the kill switch still works, history only shows host names.

## Features

- **Kill switch** (`Cmd+Shift+9`, works while Chrome is in front): blocks new requests, closes open connections and drops queued ones. It can also pause Chrome's network process so open WebSockets stop too.
- **Intercept**: hold requests (and responses if you want), edit the raw text, then forward or drop.
- **HTTP history**: requests and decoded responses, with the process they came from.
- **Repeater**: edit a request and send it again.
- **Chrome only**: traffic from other apps passes through untouched.

## Known limits

- Connections opened before the app started do not go through the proxy. The "pause network process" option stops those too.
- If Chrome skips the system proxy (`--proxy-server`, a proxy extension or a company policy), nothing reaches the app.
- The UI is in Turkish for now.

## Türkçe

Açık Chrome pencerelerindeki istekleri tek tuşla durduran küçük bir macOS uygulaması.
Chrome'u yeniden başlatmak ya da eklenti kurmak gerekmez. Burp benzeri basit bir intercept proxy olarak da kullanılabilir.

**Kurulum:** [Releases](https://github.com/AE52/stopmyreq/releases) sayfasından Mac'ine uygun zip'i indir (Apple Silicon: `arm64`, Intel: `x64`). Uygulama imzalı değil; "hasarlı" uyarısı alırsan `xattr -cr /Applications/StopMyReq.app` komutunu çalıştır.

**Kaynaktan çalıştırma:** `cd app && npm install && npm start`

- Açılınca macOS sistem proxy'sini `127.0.0.1:8899` yapar, kapanınca eski ayarları geri yükler.
- **Kill switch** (`Cmd+Shift+9`): Chrome'dan gelen tüm istekleri keser. İstersen Chrome'un ağ sürecini de dondurur.
- **Intercept**, **HTTP History** ve **Repeater** sekmeleriyle istekleri tutabilir, düzenleyip tekrar gönderebilirsin.
- HTTPS içeriğini görmek için **Ayarlar → CA'yı anahtar zincirine ekle ve güven**.
- Uygulama açılmadan önce kurulmuş bağlantılar proxy'den geçmez; "ağ sürecini dondur" seçeneği bunları da durdurur.

## License

MIT
