# StopMyReq

A small desktop app for macOS and Windows that stops requests from your open browser windows with one key.
Works with Chrome, Edge, Brave, Arc, Vivaldi and Opera. No browser restart, no extension. It also works as a simple intercepting proxy, a bit like Burp.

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

- On start it points the system proxy at `127.0.0.1:8899`. Open browser windows pick it up right away.
- On quit the old proxy settings are put back. If the app crashes, they are put back on the next start.
- To see HTTPS content, open **Settings** and click **Trust certificate**. Without it the kill switch still works, history only shows host names.

## Features

- **Kill switch** (`Cmd+Shift+9` / `Ctrl+Shift+9`, works while the browser is in front): blocks new requests, closes open connections and drops queued ones. It can also pause the browser's network process so open WebSockets stop too.
- **Intercept**: hold requests (and responses if you want), edit the raw text, then forward or drop.
- **History**: requests and decoded responses with the process they came from. Filter by text or status, move with the arrow keys. Copy a request as cURL or save the list as a HAR file.
- **Repeater**: edit a request and send it again.
- **Browsers**: pick which browsers to stop in Settings. Traffic from other apps passes through untouched.
  Only Chrome is tested so far, the others use the same Chromium process layout. On Windows, Chromium runs as `chrome.exe` and counts as Chrome.

## Use it from Claude Code (MCP)

StopMyReq has a built-in MCP server, so AI tools can read the captured requests and use the kill switch, intercept and repeater.

1. Open **Settings → AI (MCP)**, turn on **MCP server** and save.
2. Click **Copy command** and run it in a terminal. It looks like this:

   ```sh
   claude mcp add --transport http --scope user stopmyreq http://127.0.0.1:8898/mcp --header "Authorization: Bearer <token>"
   ```

3. Ask Claude things like "list the failed requests to api.example.com", "show me the login request" or "turn on the kill switch".

Other MCP clients can use **Copy JSON config**. Tools: `get_status`, `list_requests`, `get_request`, `get_curl`, `set_kill_switch`, `set_intercept`, `list_intercepted`, `forward_request`, `drop_request`, `send_request`, `clear_history`.

The server only listens on `127.0.0.1` and needs the token. It is off by default. Keep in mind the AI can see everything StopMyReq records, cookies and tokens too. Turn off **Allow changes** for read only access.

## Known limits

- Connections opened before the app started do not go through the proxy. The "pause network process" option stops those too.
- If the browser skips the system proxy (`--proxy-server`, a proxy extension or a company policy), nothing reaches the app.
- Firefox and Safari are not supported for now.

## Building

```sh
cd app
npm run dist:mac   # zip for arm64 and x64
npm run dist:win   # NSIS installer for x64 and arm64
npm test           # parser and proxy tests
```

To sign, point these at a `.p12` file (a self-signed code signing certificate works):

- macOS: `SMR_SIGN_P12`, `SMR_SIGN_PASS`
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`

Without them the Mac app gets an ad-hoc signature and the Windows build is unsigned.

## Türkçe

Açık tarayıcı pencerelerindeki istekleri tek tuşla durduran küçük bir macOS ve Windows uygulaması.
Chrome, Edge, Brave, Arc, Vivaldi ve Opera ile çalışır. Tarayıcıyı yeniden başlatmak ya da eklenti kurmak gerekmez. Burp benzeri basit bir intercept proxy olarak da kullanılabilir.

**Kurulum:** [Releases](https://github.com/AE52/stopmyreq/releases) sayfasından sistemine uygun dosyayı indir. Mac için `mac-arm64` ya da `mac-x64` zip'ini, Windows için `Setup-x64` ya da `Setup-arm64` kurulum dosyasını seç.
Uygulama kendinden imzalı bir sertifikayla imzalı, bu yüzden ilk açılışta uyarı çıkar:

- **macOS:** Uygulamaya sağ tıklayıp **Aç**'ı seç. "Hasarlı" uyarısı alırsan `xattr -cr /Applications/StopMyReq.app` komutunu çalıştır.
- **Windows:** SmartScreen uyarısında **Ek bilgi → Yine de çalıştır**'a tıkla.

**Kaynaktan çalıştırma:** `cd app && npm install && npm start`

- Açılınca sistem proxy'sini `127.0.0.1:8899` yapar, kapanınca eski ayarları geri yükler.
- **Kill switch** (`Cmd+Shift+9` / `Ctrl+Shift+9`): seçili tarayıcılardan gelen tüm istekleri keser. İstersen tarayıcının ağ sürecini de dondurur.
- Hangi tarayıcıların durdurulacağını **Settings → Browsers** bölümünden seçebilirsin. Şimdilik sadece Chrome'da test edildi, diğerleri aynı Chromium yapısını kullanıyor.
- **Intercept**, **History** ve **Repeater** sekmeleriyle istekleri tutabilir, düzenleyip tekrar gönderebilirsin. History'deki bir isteği cURL olarak kopyalayabilir, listeyi HAR dosyası olarak kaydedebilirsin.
- HTTPS içeriğini görmek için **Settings → Trust certificate**.
- **Claude Code / MCP:** **Settings → AI (MCP)** bölümünden MCP sunucusunu aç, **Copy command** ile kopyaladığın `claude mcp add ...` komutunu terminalde çalıştır. Sonra Claude'a "hata veren istekleri listele" ya da "kill switch'i aç" gibi şeyler sorabilirsin. Sunucu sadece bu bilgisayardan ve token ile erişilebilir, varsayılan olarak kapalıdır. Yapay zeka kaydedilen her şeyi (cookie ve token'lar dahil) görebilir.
- Uygulama açılmadan önce kurulmuş bağlantılar proxy'den geçmez; "pause network process" seçeneği bunları da durdurur.

## License

MIT
