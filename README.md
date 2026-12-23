# HTML 內嵌預覽

在 VS Code 裡點擊 `.html` / `.htm` 檔案，直接在分頁內看到網頁，不需要切換視窗。

## 安裝

從 [Releases](https://github.com/havefree456/html-inline-preview/releases) 下載 `.vsix` 後執行：

```bash
code --install-extension html-inline-preview-0.1.1.vsix
```

或在 Extensions 面板右上角的 `…` 選 **Install from VSIX…**。用 Remote-SSH / WSL 時，要安裝在遠端那一側。

## 使用

| 想做的事 | 操作 |
| --- | --- |
| 預覽網頁 | 直接點 HTML 檔案 |
| 切換為文字編輯器 | 控制列右側的「文字編輯器」，或 `Ctrl+Shift+V` |
| 從文字編輯器切回預覽 | 分頁列右上角的預覽圖示，或 `Ctrl+Shift+V` |
| 邊改邊看 | 控制列的「並排編輯」，輸入後約 0.3 秒自動更新，不必存檔 |
| 重新整理 | 控制列左側的重新整理，或在網頁內按 `F5` |

- 網頁用到的 CSS、JS、圖片等檔案有變動時也會自動更新，並保留捲動位置。
- 點站內連結會在同一個預覽中換頁，控制列會出現「返回」；外部連結用系統瀏覽器開啟。
- Git diff 仍然顯示文字比對，不受影響。

## 想改回預設開文字編輯器

在 `settings.json` 加入下面的設定。需要預覽時再按分頁列右上角的圖示：

```json
"workbench.editorAssociations": {
  "*.html": "default",
  "*.htm": "default"
}
```

## 限制

- 從搜尋結果點進 HTML 檔案時也會開啟預覽，不會跳到該行；要跳行請先切換為文字編輯器。
- `alert()` 會改用 VS Code 通知顯示；`confirm()` 和 `prompt()` 無法顯示，一律視為取消。
- 只提供靜態檔案。需要後端或 dev server（Vite、PHP 等）的專案無法完整預覽。
- 單獨開啟、不在工作區資料夾內的檔案，只能載入同一層及其子資料夾的資源。
- 超過 50 MB 的 HTML 檔案無法預覽（VS Code 對文字檔的限制）。

## 安全性

- 網頁由只綁在 `127.0.0.1` 的本機伺服器提供，網址含隨機金鑰，其他程式或網站無法猜到。
- 預覽中的網頁可以讀取同一工作區的檔案，但讀不到工作區以外的檔案（工作區內的 symlink 除外），以及 `.env`、`.git` 等隱藏檔。
- 在受限模式（未信任的工作區）中，不會執行網頁內的 JavaScript。

## 開發

純 JavaScript，沒有建置步驟，也沒有執行期相依套件。用 VS Code 開啟這個資料夾後按 `F5` 就能試跑。

```
src/extension.js       註冊編輯器與指令、監看檔案變更、產生控制列 HTML
src/previewServer.js   本機靜態伺服器
media/toolbar.*        控制列的外觀與行為
media/client.js        注入到網頁內的腳本（自動更新、連結、快捷鍵）
```

```bash
npm install
npm run check     # 型別檢查
npm test          # 自動測試
npm run package   # 產生 .vsix
```
