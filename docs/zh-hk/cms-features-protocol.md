# CMS 功能協定

> **已遷移。** 本協定現於 [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/zh-hant/cms-features-protocol.md) 維護（[線上閱讀](https://lionrockjs.github.io/worker-cms-protocol/zh-hant/cms-features-protocol.html)）。請在該處修改。此副本保留，供本儲存庫的測試及工具使用。

**版本：** 1（草案）
**狀態：** 待發表草案
**原文：** [英文版](../cms-features-protocol.md)。如兩個版本有歧異，以英文版為準。
**參考 CMS：** Worker CMS（本儲存庫）
**相關文件：** [CMS 核心協定](cms-core-protocol.md)、[CMS 發佈協定](cms-publish-protocol.md)、[CMS 插件協定](plugin-protocol.md)

本文件規定內容管理系統（CMS）中其他軟件能察覺到的選用功能：媒體檔案、搜尋、介面語言、點數、背景工作、設定檔及審計日誌。目標是讓開發者能以任何程式語言實作其中任何一項，而來自其他 CMS 的插件、網站及設定仍可運作。每一章均獨立成篇。CMS 可只提供其中一項功能，而不提供其餘各項。

## 目錄

1. [慣例](#1-慣例)
2. [範圍](#2-範圍)
3. [符合性](#3-符合性)
4. [媒體](#4-媒體)
5. [搜尋與批量操作](#5-搜尋與批量操作)
6. [介面語言](#6-介面語言)
7. [點數](#7-點數)
8. [背景工作](#8-背景工作)
9. [設定檔](#9-設定檔)
10. [審計日誌](#10-審計日誌)
11. [版本與擴充](#11-版本與擴充)
12. [安全考慮](#12-安全考慮)
13. [附錄 A：測試向量](#附錄-a測試向量)
14. [附錄 B：實作檢查清單](#附錄-b實作檢查清單)
15. [附錄 C：參考 CMS 說明](#附錄-c參考-cms-說明)

---

## 1. 慣例

本文件以粗體標示規範用語：**必須**（MUST）、**不得**（MUST NOT）、**必需**（REQUIRED）、**應**（SHOULD）、**不應**（SHOULD NOT）、**建議**（RECOMMENDED）、**可**（MAY）及**選用**（OPTIONAL）。只有以粗體出現時，這些用語才按 RFC 2119 及 RFC 8174 對相應英文大寫用語的定義解釋。

頁面、lect、標籤、blueprint 及其他內容用語，定義見[核心協定](cms-core-protocol.md#1-慣例)。JSON 以 UTF-8 編碼。「管理員」指擁有 `admin` 角色的使用者。

## 2. 範圍

部分功能的規則已載於其他協定。下表說明所在位置：

| 功能 | 規則 |
| --- | --- |
| 頁面、版本、回收筒、標籤、內容語言 | [核心協定](cms-core-protocol.md) |
| 由管理員定義的類型 | 核心協定[第 8 節](cms-core-protocol.md#8-內容類型) |
| 使用者、角色、權限、頁面存取 | 核心協定[第 11 節](cms-core-protocol.md#11-使用者角色與權限) |
| 發佈及提交內容 | [發佈協定](cms-publish-protocol.md) |
| 插件，以及其檔案、狀態、限制及保留 | [插件協定](plugin-protocol.md) |
| 還有誰開啟了頁面、即時編輯 | 插件協定[第 13.9 節](plugin-protocol.md#139-在線狀態與即時編輯) |
| 媒體 | 第 4 節 |
| 搜尋及批量操作 | 第 5 節 |
| 介面語言 | 第 6 節 |
| 點數 | 第 7 節，連同插件協定[第 10.6 節](plugin-protocol.md#106-點數) |
| 背景工作 | 第 8 節 |
| 在 CMS 之間搬移設定 | 第 9 節 |
| 審計日誌 | 第 10 節，連同插件協定[第 10.7 節](plugin-protocol.md#107-審計與保留) |

以下各項毋須固定規則，因為其他軟件無從分辨其差異：

- 使用者如何登入，以及多人是否共用一個登入帳戶。每個人都是獨立的使用者，各有自己的 `id`；
- 資料庫索引及快取；
- 後台畫面的設計。

## 3. 符合性

第 4 至 10 節各自為**選用**。CMS 遵從某一節的全部內容（該節標明為**選用**的部分除外），即屬符合該節。

| 章節 | 不支援時 |
| --- | --- |
| 媒體（4） | `/media/` 回應 `404`。編輯者仍可輸入別處圖片的網址 |
| 搜尋（5） | 其畫面回應 `404`。插件仍可搜尋，這屬於插件協定的 Core 部分 |
| 介面語言（6） | 後台只有一種語言。文字目錄的網址仍會以該語言回應 |
| 點數（7） | 所有插件動作均為免費，點數路由回應 `404` |
| 背景工作（8） | 需時較長的工作在使用者等待期間執行 |
| 設定檔（9） | 須人手重新輸入設定 |
| 審計日誌（10） | 插件協定的審計路由回應 `404` |

以下權限屬於本文件，是對核心協定[第 11.3 節](cms-core-protocol.md#113-權限)清單的補充：

| 權限 | 允許 |
| --- | --- |
| `media:upload` | 上載檔案 |
| `credits:share` | 把共用錢包的點數給予使用者 |
| `audit:read` | 讀取審計日誌 |

## 4. 媒體

### 4.1 值與網址

編輯者上載的檔案有一個「鍵」（key），例如 `upload/2026/4/1/5b1f0c52-cover.jpg`。它在 lect 中的值是 `/media/` 加上該鍵。

- 鍵**必須**只使用字母、數字、`-`、`_`、`.` 及 `/`，令鍵與網址的文字相同。
- 鍵**不得**再用於另一個檔案。瀏覽器及網站會長時間保存副本。每次新上載都取得新的鍵，即使檔案名稱相同亦然。
- 該值沒有主機名稱，因此內容可搬到另一個 CMS。後者需要在相同的鍵之下有該檔案的副本。
- 媒體欄位亦可載有別處檔案的完整網址。讀取端**必須**接受兩者。網站的規則載於發佈協定[第 10.3 節](cms-publish-protocol.md#103-顯示內容)。

### 4.2 上載

`POST /admin/upload` 接收載有一個或多個檔案的 `multipart/form-data` 主體。它供後台頁面使用，條件與插件協定[第 13.7 節](plugin-protocol.md#137-主機頁面與動作)的動作相同，並需要 `media:upload`。

| 欄位 | 意思 |
| --- | --- |
| 任何名稱，內容為檔案 | 要儲存的檔案。CMS **必須**在一次請求中接受至少 10 個 |
| `dir` | **選用**。鍵的第一部分 |

```json
{
  "success": true,
  "files": ["/media/upload/2026/4/1/5b1f0c52-cover.jpg"],
  "errors": [{ "file": "notes.html", "error": "file_type_not_allowed" }]
}
```

- `files` 載有要放入 lect 的值，次序與已儲存的檔案相同。
- 只要有至少一個檔案已儲存，狀態碼即為 `200`，而 `success` 為 true。用戶端亦**必須**查看 `errors`。
- 如沒有儲存任何檔案，`success` 為 false，狀態碼取自第一個錯誤。
- 如整個請求被拒絕，回應為 `{ "success": false, "error": "..." }`。

| 狀態碼 | `error` | 原因 |
| --- | --- | --- |
| 413 | `file_too_large`、`too_many_files` | 超出 CMS 的限制 |
| 415 | `file_type_not_allowed` | 副檔名不在 CMS 的清單上 |
| 415 | `content_type_mismatch` | 瀏覽器傳送的類型與副檔名不符 |
| 415 | `file_content_mismatch` | 起始位元組與副檔名不符 |
| 422 | `file_scan_rejected` | 惡意軟件掃描有所發現 |
| 501 | 自由文字 | CMS 沒有儲存檔案的地方 |
| 503 | `file_scan_unavailable`、`file_upload_unavailable` | 請稍後再試 |

### 4.3 接受的檔案

CMS 按檔案名稱的副檔名判斷，不分大小寫。它**必須**有一份容許的副檔名清單，並拒絕其他一切，包括沒有副檔名的名稱。它**應**接受以下各項：

| 副檔名 | 儲存類型 | 亦可能傳送為 | 起始位元組（十六進制） |
| --- | --- | --- | --- |
| `jpg`、`jpeg` | `image/jpeg` | | `FFD8FF` |
| `png` | `image/png` | | `89504E47` |
| `gif` | `image/gif` | | `47494638` |
| `webp` | `image/webp` | | `52494646`，以及由位元組 8 起的 `57454250` |
| `avif` | `image/avif` | | 由位元組 4 起的 `66747970` |
| `mp4` | `video/mp4` | | 由位元組 4 起的 `66747970` |
| `webm` | `video/webm` | | |
| `mp3` | `audio/mpeg` | `audio/mp3` | |
| `pdf` | `application/pdf` | | `25504446` |
| `csv` | `text/csv` | `application/vnd.ms-excel` | |
| `txt` | `text/plain` | | |
| `zip` | `application/zip` | `application/x-zip-compressed` | |
| `woff2` | `font/woff2` | | |

- CMS **不得**接受 `html`、`svg` 或 `xml`，亦**不得**接受任何其他會讓瀏覽器在提供該檔案的 origin 上執行其指令碼的格式。
- 如瀏覽器傳送了類型，它**必須**是儲存類型，或第三欄所列的類型。沒有傳送類型亦可。
- CMS **必須**儲存本表所列的類型，永遠不採用所傳送的類型。
- 如本表列有起始位元組，則**必須**相符。

### 4.4 提供檔案

`GET /media/<key>` 向任何人提供檔案，毋須登入。未知的鍵回應 `404`。CMS **必須**傳送以下標頭：

| 標頭 | 值 |
| --- | --- |
| `Content-Type` | 儲存類型 |
| `X-Content-Type-Options` | `nosniff` |
| `Content-Security-Policy` | `default-src 'none'; sandbox` |
| `Cache-Control` | `public`，並附有較長的 `max-age`。**建議**為一年 |
| `Content-Disposition` | `attachment` 及檔案名稱，用於所有不在瀏覽器中顯示的類型 |

- 只有圖片、`video/mp4`、`video/webm` 及 `audio/mpeg` 會在瀏覽器中顯示。SVG 在此不算圖片。經其他途徑進入儲存空間的檔案，仍然不獲信任。
- CMS **不得**傳送會阻止其他網站顯示該檔案的 `Cross-Origin-Resource-Policy`。
- CMS **應**按 RFC 9110 所述，回應要求檔案其中一部分的 `Range` 請求。有些瀏覽器缺少它便不能播放影片。

### 4.5 私有檔案

**選用**。CMS **可**保存並非人人可看的檔案。如有此功能：

- 對這些檔案，`/media/<key>` **必須**回應 `404`，與未知的鍵完全相同。否則回應會透露檔案存在。
- 如 CMS 無法查明檔案是否私有，**不得**送出檔案，而應以 `503` 及 `Cache-Control: no-store` 回應。
- CMS 從另一個會檢查使用者的網址提供這些檔案，並附上 `Cache-Control: no-store`。

插件或網站取得檔案時如收到 `404`，**應**把該位置顯示為空白。

### 4.6 刪除

刪除檔案不會改變使用它的頁面。CMS **應**在刪除前顯示哪些頁面正在使用。更改或刪除頁面**不得**刪除其檔案，因為舊版本、已發佈副本及其他頁面亦可能使用它們。

## 5. 搜尋與批量操作

插件以 `POST /pages/search` 搜尋，見插件協定[第 9.3 節](plugin-protocol.md#93-post-pagessearch)，並按其[第 13.7 節](plugin-protocol.md#137-主機頁面與動作)連結到搜尋畫面。本節說明兩者會找到哪些頁面。沒有該畫面的 CMS，為了插件仍**必須**遵從第 5.1 至 5.3 節。

### 5.1 搜尋甚麼

- 搜尋涵蓋所要求頁面類型的草稿，永遠不包括回收筒、舊版本或已發佈副本。
- 使用者或插件不可讀取的頁面**不得**出現在結果中，亦不計入總數。
- 加密欄位另有規則，載於插件協定[第 8.6 節](plugin-protocol.md#86-搜尋已標示的欄位)。

### 5.2 字詞配對

文字包含某字詞，即屬相符。

- `A` 至 `Z` 不分大小寫。其他字母亦**可**如此。
- 空格代表任何字元，或沒有字元。`spring gala` 會找到「Spring charity gala」，但 `gala spring` 不會。
- `%` 及 `_` **可**配對到自身以外的字元。
- 很長的字詞亦**必須**有效。有些資料庫會限制模式的長度。
- 沒有 `path` 時，會在頁面名稱及整個 lect 中查找字詞。CMS 亦**可**配對當中的鍵名。
- 有 `path` 時，只計算該處的值。指向多語欄位而沒有指明語言的路徑，涵蓋所有語言。`[*]` 涵蓋所有項目，即使路徑中有多於一個亦然。數字以十進制文字比較。
- 字詞與文字本身比較，而非與其 JSON 形式比較。因此帶引號的字詞可找到帶引號的文字。
- 標籤不包括其下層標籤。
- 有中文內容的 CMS **應**讓繁體與簡體字互相配對。

### 5.3 組合條件

一項條件可以有字詞及標籤，此時頁面**必須**與字詞相符，並具有所有該等標籤。多項條件以運算子組合：

| 運算子 | 找到 |
| --- | --- |
| `AND` | 符合所有條件的頁面 |
| `OR` | 符合至少一項條件的頁面 |
| `NOT` | 符合第一項條件，而不符合其他任何條件的頁面 |

排序值相同的頁面**必須**有固定次序，令分頁結果既不重複亦不遺漏。如頁面的排序欄位為空，則不論排序方向，該頁面都排在最後。

### 5.4 批量操作

**選用**。CMS **可**讓使用者更改搜尋所找到的全部頁面。插件及網站會察覺到結果，因此：

- 頁面集合**必須**在開始時確定。期間有所改變的頁面，既不會加入亦不會離開該集合。
- **必須**在更改每個頁面時檢查使用者的權限及頁面存取，而非只在開始時檢查。
- 每個頁面的更改，與使用者單獨更改該頁面相同，會有版本、生命週期事件，並受發佈規則約束。事件**可**一併傳送。
- 如部分頁面失敗，其餘頁面保持已更改的狀態，而 CMS **必須**告知使用者完成及被拒絕的數目。
- 取代文字只更改名稱及欄位值中完全相符的部分。它**不得**更改鍵、指標、加密值，或任何以 `_` 開頭的鍵，但 `_blocks` 內的內容除外。

## 6. 介面語言

後台介面的語言與內容的語言各自獨立，見核心協定[第 10 節](cms-core-protocol.md#10-語言)。插件從 `x-cms-ui-locale` 得知介面語言，其範本亦據此翻譯。

### 6.1 語系

語系（locale）有與核心協定相同格式的代碼、書寫方向 `ltr` 或 `rtl`，並可**選用**另一個語系作後備。CMS **必須**有 `en` 的文字，因為插件未翻譯的部分依賴它。管理員**可**停用 `en`，使之不再是使用者的選項。

### 6.2 選擇語系

CMS 採用以下各項中第一個可用者：

1. 使用者所選的語系；
2. 瀏覽器 `Accept-Language` 所列的語言，按所給次序；
3. `en`；如 `en` 已停用，則為第一個可用的語系。

對每個候選項，先尋找代碼相同者，然後採用第一個首段相同的可用語系。因此，如 `zh-hant` 是中文語系中的第一個，`zh-tw` 便會得到它。

### 6.3 文字目錄

`GET /admin/i18n/catalog/<locale>` 以扁平的 JSON 物件回應某語系的全部文字，並需要已登入的使用者。CMS 分層建立它，較後的層會取代較前一層的文字：

1. `en`；
2. 該語系的後備語系，由最遠者開始；
3. 該語系本身。

在每個語系內，次序為：插件的文字、CMS 的文字、管理員所作的更改。因此插件不能更改 CMS 的文字。

- 翻譯檔案可以巢狀。`{ "common": { "save": "Save" } }` 得出鍵 `common.save`。並非文字的值會略去。
- 未知或已停用的語系會得到 `en` 的目錄。如 `en` 亦已停用，或代碼不可能是語系，則回應 `404`。
- 文字為純文字。管理員的更改**不得**包含 `<`、`>`、`{{` 或 `{%`。
- 沒有文字的鍵，顯示範本所給的後備文字。

## 7. 點數

CMS 可就插件的動作向使用者收費。Manifest 條目及 API 路由載於插件協定[第 10.6 節](plugin-protocol.md#106-點數)。本節說明由誰支付、金額多少及何時支付。

### 7.1 錢包

錢包以一種貨幣持有整數點數，共有三種：

| 錢包 | 屬於 |
| --- | --- |
| 使用者 | 一個使用者 |
| 共用 | 此 CMS 的所有人 |
| 插件 | 一個插件，由它以 `POST /credits/plugin-grant` 充值 |

- 結餘**不得**低於零，即使兩項收費同時到達亦然。
- 每次變更**必須**在同一交易內記入帳本，載明金額、新結餘、動作、使用者、插件及時間。帳本記錄**不得**更改或移除。
- CMS **必須**有貨幣 `credit`，並**應**有 `diamond`；現有插件以後者用於令營運者付出真實金錢的動作，例如短訊。沒有它，這些動作便是免費的。
- 沒有任何機制把一種貨幣轉換為另一種。

### 7.2 價格

動作的價格是管理員為它輸入的金額。如沒有輸入，則為 manifest 中的 `default`，或 0。輸入 0 即表示免費。新價格由下一次收費起生效。

### 7.3 由誰支付

每次收費，CMS 按以下次序嘗試相同貨幣的錢包：

1. 宣告該價格的插件的錢包；
2. 使用者的錢包；
3. 共用錢包。

- 由第一個足以支付全額的錢包支付全部款項。一項收費永不拆分。
- 如有 `plugin_only`，只計算第一個錢包。
- 插件的錢包**不得**用來支付另一插件所宣告的價格。
- 未知的使用者**必須**在嘗試共用錢包之前被拒絕。
- 回應中的 `source` 指出錢包：`plugin`、`user` 或 `shared`。

### 7.4 建立頁面

`page_create` 價格適用於建立或複製頁面的所有途徑，包括 CMS 自己的編輯器。從回收筒還原及匯入提交內容均為免費。

- 如多個插件為同一頁面類型定價，所有價格均須支付。先以每個插件的錢包嘗試支付其自身部分，餘下的按貨幣加總，再按第 7.3 節收費。
- 要麼所有部分都已支付，要麼全部不支付；未付款便不會建立頁面。
- 要求建立多個頁面的請求，以整體付款。

### 7.5 退款

如已收費而其後工作確定失敗，CMS **必須**把點數退回原先付款的錢包。如無法確定工作是否已完成，則**不得**自行退款，而要向管理員回報。

### 7.6 經常性費用

插件回報使用者正在使用的數量，CMS 則每月收費一次。收費為 `ceil(units / per) * price`。

| | `advance` | `arrears` |
| --- | --- | --- |
| 支付 | 下一個月 | 剛結束的一個月 |
| 單位數 | 最近一次回報 | 自上次收費以來的最高回報 |
| 首次收費 | 立即 | 首次回報後一個月 |

- 下次收費在上一個到期日之後一個月，UTC 時刻相同。如該月沒有這一天，則為該月最後一天。
- 如曾錯過收費，例如因為 CMS 停止運作，只會補收一次，而下一次則在現在起一個月之後。
- 插件由 `advance` 轉為 `arrears` 時，首個到期日不收費，因為該月已付。由 `arrears` 轉為 `advance` 時，則一併收取舊的一個月及下一個月。
- 如沒有錢包足以支付，狀態變為 `past_due`，CMS 每天再試。期間使用者還可以做甚麼，由插件決定。
- 回報為 0 之後，下一個到期日會結清欠款，狀態變為 `canceled`。其後如有大於 0 的回報，則重新開始。
- 如插件沒有回應，CMS 會等待而不收費。如其 manifest 不再有該價格，狀態變為 `canceled`。

### 7.7 移除插件

移除插件時，插件自己錢包內的點數會作廢。此事**必須**記入帳本。使用者的記錄及結餘則會保留。

## 8. 背景工作

CMS **可**先回應使用者，稍後才執行需時較長的工作。

### 8.1 所有工作的規則

- **必須**先儲存工作，才告知使用者工作將會完成。
- 工作開始時，CMS **必須**再次檢查使用者是否仍然啟用，以及是否仍有權限。如否，便停止，不再更改任何內容。
- 兩個 worker **不得**執行同一項工作。

### 8.2 插件的動作

CMS 可暫時擱置送往 `/admin/plugins/<id>/*` 的 `POST`，以重新導向至該插件某頁面的方式回應使用者，稍後才把請求送往插件。

版本 1 沒有欄位可供插件要求這樣做。使用者看不到插件的回應，因此 CMS **必須**只對它認識的動作如此處理。想稍後才執行較長工作的插件，**應**使用自己的佇列。

稍後送出的請求，其方法、路徑、查詢、`Content-Type` 及主體均相同，並且有：

- `x-cms-background-job: 1`；
- `x-cms-operation-id`，再次傳送請求時保持不變；
- 當時才製作的 `x-cms-user`，載有使用者目前的權限及新的 acting token。CMS **不得**把 token 與工作一起儲存。

狀態碼 200 至 399 表示完成。如為任何其他回應或沒有回應，CMS 無法得知插件做了甚麼。它**不得**以另一個 id 再次傳送該請求，並**應**告知管理員。

## 9. 設定檔

管理員可以用 JSON 檔案把一個 CMS 的設定帶到另一個 CMS。該檔案永遠不載有頁面、使用者、檔案或密鑰。

### 9.1 格式

```json
{
  "format": "0xcms-config",
  "version": 1,
  "exportedAt": "2026-04-01T09:00:00.000Z",
  "source": "https://cms.example.com",
  "sections": {
    "taxonomies": [{ "slug": "topic", "name": "Topics" }],
    "tags": [{ "slug": "news", "name": "News", "weight": 2, "taxonomy": "topic", "parent": null, "lect": {} }]
  }
}
```

- `format` 及 `version` **必須**與此完全相同。`sections` **必須**是由陣列組成的物件。任何其他檔案，CMS **必須**整份拒絕。
- `exportedAt` 及 `source` 供人閱讀。CMS **不得**據此作任何決定。
- `classification` 為**選用**：`none`、`PII`、`CONFIDENTIAL`、`SPI` 或 `PHI`，表示檔案的敏感程度。
- 檔案最大為 2,000,000 位元組。較大的匯出會分成多個檔案，每個均為完整檔案，`exportedAt` 相同，並按次序匯入。

### 9.2 部分

| 部分 | 項目 | 識別依據 |
| --- | --- | --- |
| `plugins` | `url`、`label`、`enabled`、`sortOrder`、`config` | `url` |
| `taxonomies` | `slug`、`name` | `slug` |
| `tags` | `slug`、`name`、`weight`、`taxonomy`、`parent`、`lect` | `slug` |
| `block_types` | `slug`、`name`、`blueprint`、`weight` | `slug` |
| `page_types` | 與區塊類型相同，另有 `blockLists` 及 `taxonomyLists` | `slug` |
| `page_type_extensions` | `slug`、`blocks`、`taxonomies` | `slug` |
| `locales` | `kind: "locale"`，連同 `code`、`label`、`content_enabled`、`ui_enabled`、`direction`、`fallback_code`、`weight` | `code` |
| `locales` 的最後一項 | `kind: "default"`，連同 `code`，即預設內容語言 | |
| `translations` | `locale`、`key`、`value`，為管理員更改過的文字 | `locale` 及 `key` |
| `roles` | `name`、`builtin`、`label`、`permissions` | `name` |
| `system_settings` | `key`、`value`，兩者均為文字 | `key` |

- 標籤的 `taxonomy` 及 `parent`，以及頁面類型的清單，均為 slug。檔案內**不得**有 id，因為 id 在不同 CMS 之間並不相同。
- `page_type_extensions` 是核心協定[第 8.1 節](cms-core-protocol.md#81-來源)所述，對其他來源的類型所作的新增。
- `system_settings` 的鍵屬於寫出該檔案的 CMS。另一個 CMS 只使用它認識的鍵。
- 插件的 `config` **必須**只包含其 manifest 在 `portableConfigFields` 所列的鍵。

### 9.3 匯出

- 匯出**不得**包含密鑰、token 或金鑰，亦**不得**說明插件受信任或已獲批准。
- 略去角色 `admin`。
- 使用者需要每個部分的相應權限，例如標籤需要 `tag:write`。對不可查看個人資料的使用者，標籤 lect 內的個人資料會遮蔽。

### 9.4 匯入

匯入會新增及更改，**不得**刪除任何不在檔案內的內容。

- 不論各部分在檔案內的次序，均按第 9.2 節表格的次序匯入。在同一部分內，上層項目或後備語系先於依賴它的項目。
- 每個項目經過的檢查，與使用者人手輸入時相同，並採用執行匯入的使用者的權限。
- CMS **必須**略過未知的部分或無效的項目，告知使用者，然後繼續處理其餘內容。
- 再次匯入同一檔案**必須**不改變任何內容。
- 新的插件會得到新的密鑰，但沒有任何批准。管理員須連接並批准它。已存在的插件，其密鑰、信任級別及批准維持不變。
- 角色永遠不會得到此 CMS 不認識的權限。**必須**告知使用者哪些權限被略去。`admin` **不得**改變。
- CMS **應**在匯入前顯示將會改變的內容。

## 10. 審計日誌

審計日誌說明誰在何時做了甚麼。插件按插件協定[第 10.7 節](plugin-protocol.md#107-審計與保留)加入記錄，並讀取某頁面的記錄。

### 10.1 事件

| 欄位 | 意思 |
| --- | --- |
| `seq` | 只會遞增的數字。由於多個事件可能時間相同，次序以它為準 |
| `event_id` | 在每份副本中均保持不變的 UUID |
| `occurred_at` | ISO 8601，採用 UTC，精確至毫秒 |
| `event_class` | `auth`、`read`、`mutation`、`export` 或 `admin` |
| `data_class` | `none`、`pii`、`confidential`、`spi` 或 `phi`，按此次序：所涉及的最敏感資料 |
| `retention_class` | 規定保存多久的規則名稱 |
| `action` | 例如 `page.update`：對象種類、一點、所做的事 |
| `outcome` | `success`、`denied` 或 `error` |
| `actor_user_id`、`actor_roles` | 使用者，以及其當時的角色。沒有人登入時為 null |
| `acting_via` | 執行該動作的插件，不論是自行執行或代使用者執行 |
| `session_sid`、`request_id`、`source_ip`、`user_agent` | 請求的來源 |
| `target_type`、`target_id` | 動作的對象 |
| `target_ids`、`target_count` | 如有多個對象，為寫成文字的 JSON 清單（**可**截短），以及完整數目 |
| `container_key` | 資料所屬的頁面類型、插件或資料表 |
| `query_fingerprint` | 所搜尋內容的雜湊值 |
| `detail` | 寫成文字的小型 JSON 物件 |

- 變更**應**與其事件在同一交易內儲存，令兩者不會只有其一。角色或權限的變更則**必須**如此。至於點數，以帳本為記錄（第 7.1 節）。
- 事件**不得**載有內容、搜尋字詞、密碼或 token。使用者只以 `id` 出現。
- 任何人都不能經 CMS 更改或刪除事件，包括管理員。舊事件只會按 `retention_class` 的規則移除。
- 讀取日誌需要 `audit:read`，而讀取本身亦是一個事件。

### 10.2 封存

**選用**。舊事件可移至檔案，其形式能顯示日後的改動。一個檔案稱為一個「區段」（segment）：

- 每行一個以 JSON 表示的事件，載有第 10.1 節的所有欄位，並按該次序排列。沒有值的欄位為 `null`。每行以換行字元（line feed）結尾。檔案以 gzip 壓縮。
- 其名稱為 `audit/dt=<date>/seg-<first>-<last>.ndjson.gz`。日期為第一個事件的日期。數字為第一個及最後一個 `seq`，前面補零至 12 位。
- `segment_hash` 是未壓縮位元組的 SHA-256，以小寫十六進制表示。
- `rolling_hash` 是把前一區段的 `rolling_hash` 與本區段的 `segment_hash` 接成一段文字後的 SHA-256。第一個區段沒有前一區段，因此只取 `segment_hash` 的雜湊值。

CMS 為每個區段保存 `first_seq`、`last_seq`、`event_count` 及兩個雜湊值。

- 區段**不得**覆寫。在讀回區段並確認其雜湊值相符之前，**不得**刪除事件。
- **應**在另一系統保存雜湊值的副本。否則能同時更改檔案及雜湊值的人，便可不留痕跡地更改日誌。
- 檢查封存時，應從已儲存的位元組計算雜湊值。不要重新寫出 JSON，因為另一程式可能以不同方式寫出同一事件。

## 11. 版本與擴充

本文件為版本 1。

- 同一版本內**可**加入新的選用欄位、檔案類型、部分及錯誤代碼。程式**必須**忽略不認識的內容。
- 審計事件的新欄位放在行尾。較舊的區段維持不變。
- 移除本文件任何內容，或改變其意思，均需要新版本。

## 12. 安全考慮

- **上載**：上載的檔案與後台由同一個 origin 提供。類型清單、起始位元組的檢查，以及第 4.4 節的標頭，各自阻擋不同的攻擊，因此 CMS 三者都需要。
- **公開檔案**：任何人只要有檔案的網址就能開啟它。CMS **應**在編輯者上載之處說明這一點。把檔案轉為私有或刪除，並不影響他人已持有的副本。
- **搜尋**：總數可能洩露使用者不應看到的事。存取檢查應在搜尋之內進行，而非之後。
- **點數**：付款使用者的身分須經證明，見插件協定[第 4.6 節](plugin-protocol.md#46-代使用者行事)。不能信任插件自行指明使用者。
- **背景工作**：由點擊到執行之間有一段時間。期間收回的權利**必須**算數。
- **設定檔**：它來自外界，即使由同事送來亦然。它可能載有權限很大的角色及插件的網址，因此使用者須在匯入前看到這些內容。
- **審計日誌**：它顯示誰在處理誰的資料，須與該等資料同樣小心對待。

## 附錄 A：測試向量

以下內容屬協定的一部分。

接受的檔案（第 4.3 節），適用於清單上有該副檔名的 CMS。`bytes` 是以十六進制表示的起始位元組，`result` 是儲存類型或錯誤：

```json
[
  { "case": "An image", "name": "Cover.JPG", "type": "image/jpeg", "bytes": "ffd8ffe000104a46", "result": "image/jpeg" },
  { "case": "The browser sends no type", "name": "logo.png", "type": "", "bytes": "89504e470d0a1a0a", "result": "image/png" },
  { "case": "A type with a parameter", "name": "notes.txt", "type": "text/plain; charset=utf-8", "bytes": "48656c6c6f", "result": "text/plain" },
  { "case": "Another name for the same type", "name": "guests.csv", "type": "application/vnd.ms-excel", "bytes": "6e616d65", "result": "text/csv" },
  { "case": "WebP has two marks", "name": "a.webp", "type": "image/webp", "bytes": "524946462400000057454250", "result": "image/webp" },
  { "case": "Another RIFF file is not WebP", "name": "a.webp", "type": "image/webp", "bytes": "524946462400000057415645", "result": "file_content_mismatch" },
  { "case": "A page renamed to an image", "name": "a.png", "type": "image/png", "bytes": "3c68746d6c3e", "result": "file_content_mismatch" },
  { "case": "The type does not fit the ending", "name": "a.png", "type": "text/html", "bytes": "89504e470d0a1a0a", "result": "content_type_mismatch" },
  { "case": "HTML", "name": "a.html", "type": "text/html", "bytes": "3c68746d6c3e", "result": "file_type_not_allowed" },
  { "case": "SVG", "name": "a.svg", "type": "image/svg+xml", "bytes": "3c7376673e", "result": "file_type_not_allowed" },
  { "case": "Only the last ending counts", "name": "a.png.html", "type": "image/png", "bytes": "89504e470d0a1a0a", "result": "file_type_not_allowed" },
  { "case": "No ending", "name": "README", "type": "text/plain", "bytes": "48656c6c6f", "result": "file_type_not_allowed" }
]
```

提供檔案（第 4.4 節）。`attachment` 說明瀏覽器是否要下載該檔案：

```json
[
  { "type": "image/jpeg", "attachment": false },
  { "type": "image/svg+xml", "attachment": true },
  { "type": "video/mp4", "attachment": false },
  { "type": "application/pdf", "attachment": true },
  { "type": "text/html", "attachment": true }
]
```

搜尋（第 5 節）。每項查詢都對所有頁面執行。`result` 列出 slug，次序不拘：

```json
{
  "pages": [
    {
      "slug": "spring-gala", "name": "Spring Gala", "page_type": "event", "tags": [4, 9],
      "lect": {
        "_type": "event", "_pointers": { "venue": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }, "date": "2026-05-01",
        "title": { "en": "Spring charity gala", "fr": "Bal de printemps" },
        "speakers": [{ "_weight": 0, "name": { "en": "Ada Lovelace" } }, { "_weight": 1, "name": { "en": "Grace Hopper" } }],
        "days": [
          { "_weight": 0, "talks": [{ "_weight": 0, "title": { "en": "Opening" } }] },
          { "_weight": 1, "talks": [{ "_weight": 0, "title": { "en": "Panel" } }, { "_weight": 1, "title": { "en": "Closing remarks" } }] }
        ]
      }
    },
    {
      "slug": "autumn-fair", "name": "Autumn Fair", "page_type": "event", "tags": [4],
      "lect": { "_type": "event", "seats": 120, "title": { "en": "Autumn fair" }, "motto": { "en": "Say \"yes\" to C:\\fun" } }
    },
    {
      "slug": "members", "name": "Members gala", "page_type": "news", "tags": [],
      "lect": { "_type": "news", "title": { "en": "For members" } }
    }
  ],
  "queries": [
    { "case": "Without a path, the name and the lect", "operator": "AND", "criteria": [{ "term": "GALA" }], "result": ["spring-gala", "members"] },
    { "case": "With a path, only that value", "operator": "AND", "criteria": [{ "term": "gala", "path": "title.en" }], "result": ["spring-gala"] },
    { "case": "A space stands for any characters", "operator": "AND", "criteria": [{ "term": "spring gala", "path": "title.en" }], "result": ["spring-gala"] },
    { "case": "The order of the words counts", "operator": "AND", "criteria": [{ "term": "gala spring", "path": "title.en" }], "result": [] },
    { "case": "A path without a language", "operator": "AND", "criteria": [{ "term": "printemps", "path": "title" }], "result": ["spring-gala"] },
    { "case": "Any item", "operator": "AND", "criteria": [{ "term": "hopper", "path": "speakers[*].name.en" }], "result": ["spring-gala"] },
    { "case": "Any item of any item", "operator": "AND", "criteria": [{ "term": "closing", "path": "days[*].talks[*].title.en" }], "result": ["spring-gala"] },
    { "case": "Quotation marks without a path", "operator": "AND", "criteria": [{ "term": "\"yes\"" }], "result": ["autumn-fair"] },
    { "case": "Quotation marks, a path without a language", "operator": "AND", "criteria": [{ "term": "\"yes\"", "path": "motto" }], "result": ["autumn-fair"] },
    { "case": "A backslash with the full path", "operator": "AND", "criteria": [{ "term": "c:\\fun", "path": "motto.en" }], "result": ["autumn-fair"] },
    { "case": "Not the form in JSON", "operator": "AND", "criteria": [{ "term": "\"en\"" }], "result": [] },
    { "case": "A long term", "operator": "AND", "criteria": [{ "term": "ada lovelace grace hopper opening panel closing remarks" }], "result": ["spring-gala"] },
    { "case": "A pointer", "operator": "AND", "criteria": [{ "term": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11", "path": "_pointers.venue" }], "result": ["spring-gala"] },
    { "case": "A number", "operator": "AND", "criteria": [{ "term": "120", "path": "seats" }], "result": ["autumn-fair"] },
    { "case": "All tags of one criterion", "operator": "AND", "criteria": [{ "tags": [4, 9] }], "result": ["spring-gala"] },
    { "case": "A term and a tag in one criterion", "operator": "OR", "criteria": [{ "term": "gala", "tags": [4] }], "result": ["spring-gala"] },
    { "case": "OR", "operator": "OR", "criteria": [{ "term": "autumn" }, { "term": "members" }], "result": ["autumn-fair", "members"] },
    { "case": "NOT", "operator": "NOT", "criteria": [{ "term": "gala" }, { "tags": [9] }, { "term": "autumn" }], "result": ["members"] },
    { "case": "No criteria", "operator": "AND", "criteria": [], "result": ["spring-gala", "autumn-fair", "members"] }
  ]
}
```

選擇語系（第 6.2 節）。可用的語系依次為 `en`、`zh-hant` 及 `zh-hans`：

```json
[
  { "case": "The user's choice wins", "chosen": "zh-hans", "accept_language": "en", "result": "zh-hans" },
  { "case": "The browser's language", "chosen": null, "accept_language": "zh-Hans", "result": "zh-hans" },
  { "case": "The same first part", "chosen": null, "accept_language": "fr-FR,zh-TW;q=0.8", "result": "zh-hant" },
  { "case": "A choice that is gone", "chosen": "fr", "accept_language": "en-GB", "result": "en" },
  { "case": "Nothing fits", "chosen": null, "accept_language": "fr", "result": "en" }
]
```

建立文字目錄（第 6.3 節）。`fr-ca` 的後備為 `fr`，後者沒有自己的後備：

```json
{
  "locale": "fr-ca",
  "plugin_files": {
    "en": { "common": { "save": "Plugin save" }, "sample": { "title": "Guests", "hint": "Pick one" } },
    "fr": { "sample": { "title": "Invités" } }
  },
  "cms_files": {
    "en": { "common": { "save": "Save", "cancel": "Cancel", "close": "Close", "count": 3 } },
    "fr": { "common": { "save": "Enregistrer", "cancel": "Annuler" } }
  },
  "changes": { "fr": { "common.cancel": "Retour" }, "fr-ca": { "sample.hint": "Choisissez" } },
  "catalog": {
    "common.save": "Enregistrer", "common.cancel": "Retour", "common.close": "Close",
    "sample.title": "Invités", "sample.hint": "Choisissez"
  }
}
```

由誰支付（第 7.3 節）。`wallets` 是付款前的結餘，`after` 是付款錢包的結餘：

```json
[
  { "case": "The plugin's wallet first", "amount": 50, "wallets": { "plugin": 60, "user": 100, "shared": 100 }, "source": "plugin", "after": 10 },
  { "case": "Never split", "amount": 50, "wallets": { "plugin": 49, "user": 100, "shared": 100 }, "source": "user", "after": 50 },
  { "case": "The shared wallet last", "amount": 50, "wallets": { "plugin": 0, "user": 49, "shared": 50 }, "source": "shared", "after": 0 },
  { "case": "No wallet holds enough", "amount": 50, "wallets": { "plugin": 20, "user": 20, "shared": 20 }, "error": "insufficient_credits" },
  { "case": "plugin_only", "amount": 50, "plugin_only": true, "wallets": { "plugin": 49, "user": 100, "shared": 100 }, "error": "insufficient_credits" }
]
```

經常性費用（第 7.6 節）。`before` 是到期日的訂閱，`now` 是收費時間，兩者均為 UTC。`last_billing` 是上次收費的計費方式：

```json
[
  {
    "case": "In advance, on the 31st", "price": 50, "per": 5000, "billing": "advance", "balance": 1000, "now": "2026-01-31 10:02:00",
    "before": { "quantity": 5001, "peak_quantity": 5001, "next_charge_at": "2026-01-31 10:00:00", "last_billing": null },
    "charged": 100, "after": { "status": "active", "peak_quantity": 5001, "next_charge_at": "2026-02-28 10:00:00" }
  },
  {
    "case": "In arrears, on the highest report", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 200, "peak_quantity": 2500, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 30, "after": { "status": "active", "peak_quantity": 200, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Missed months are charged once", "price": 10, "per": 1000, "billing": "advance", "balance": 1000, "now": "2026-06-10 08:00:00",
    "before": { "quantity": 1000, "peak_quantity": 1000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 10, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-07-10 08:00:00" }
  },
  {
    "case": "From advance to arrears", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 1000, "peak_quantity": 3000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 0, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "From arrears to advance", "price": 10, "per": 1000, "billing": "advance", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 1000, "peak_quantity": 3000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 40, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Nothing left in use", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 0, "peak_quantity": 1500, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 20, "after": { "status": "canceled", "peak_quantity": 0, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Not enough credits", "price": 50, "per": 5000, "billing": "advance", "balance": 10, "now": "2026-03-01 09:00:00",
    "before": { "quantity": 100, "peak_quantity": 100, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 0, "after": { "status": "past_due", "peak_quantity": 100, "next_charge_at": "2026-03-02 09:00:00" }
  }
]
```

讀取設定檔（第 9.1 節）：

```json
[
  { "case": "Only what is required", "file": { "format": "0xcms-config", "version": 1, "sections": {} }, "accepted": true },
  { "case": "Unknown keys and sections", "file": { "format": "0xcms-config", "version": 1, "extra": 1, "sections": { "weather": [] } }, "accepted": true },
  { "case": "Another version", "file": { "format": "0xcms-config", "version": 2, "sections": {} }, "accepted": false },
  { "case": "Another format", "file": { "format": "other", "version": 1, "sections": {} }, "accepted": false },
  { "case": "A section that is not a list", "file": { "format": "0xcms-config", "version": 1, "sections": { "tags": {} } }, "accepted": false },
  { "case": "No sections", "file": { "format": "0xcms-config", "version": 1 }, "accepted": false }
]
```

匯入設定（第 9.4 節）。原本沒有任何這些項目的 CMS，在匯入後會匯出相同的部分：

```json
{
  "format": "0xcms-config",
  "version": 1,
  "sections": {
    "page_types": [{ "slug": "story", "name": "Story", "blueprint": ["title", { "links": ["@url", "label"] }], "weight": 7, "blockLists": ["quote"], "taxonomyLists": ["topic"] }],
    "block_types": [{ "slug": "quote", "name": "Quote", "blueprint": ["text"], "weight": 3 }],
    "tags": [
      { "slug": "news", "name": "News", "weight": 2, "taxonomy": "topic", "parent": null, "lect": { "name": { "fr": "Nouvelles" } } },
      { "slug": "local-news", "name": "Local", "weight": 4, "taxonomy": "topic", "parent": "news", "lect": {} }
    ],
    "taxonomies": [{ "slug": "topic", "name": "Topics" }],
    "translations": [{ "locale": "en", "key": "common.save", "value": "Store" }]
  }
}
```

封存（第 10.2 節）。沒有列出的欄位為 null。每一項是載有一個事件的一個區段：

```json
[
  {
    "event": {
      "seq": 1, "event_id": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "occurred_at": "2026-05-01T09:00:00.000Z", "event_class": "mutation",
      "data_class": "none", "retention_class": "content_mutation", "action": "page.update", "outcome": "success",
      "actor_user_id": "7", "actor_roles": "editor", "target_type": "page", "target_id": "1201"
    },
    "name": "audit/dt=2026-05-01/seg-000000000001-000000000001.ndjson.gz",
    "segment_hash": "1a564336ddab49d63311e472383ec4b63bffec02b859302baa06ab8eb786bbbd",
    "rolling_hash": "fb93e340fe83ed4460d18bd4e0e54b3f908269159b140ae4f4f8f098c84434dc"
  },
  {
    "event": {
      "seq": 2, "event_id": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "occurred_at": "2026-05-01T09:00:05.120Z", "event_class": "export",
      "data_class": "pii", "retention_class": "pii_access", "action": "page.export", "outcome": "success",
      "actor_user_id": "7", "actor_roles": "editor", "acting_via": "events", "target_type": "page",
      "target_ids": "[\"1201\",\"1202\"]", "target_count": 2, "container_key": "guest", "detail": "{\"format\":\"csv\"}"
    },
    "name": "audit/dt=2026-05-01/seg-000000000002-000000000002.ndjson.gz",
    "segment_hash": "ac2cc2c473de782e334178dca4b7dd9a9ec75daa747e4382e271c93ea80f9509",
    "rolling_hash": "4a02f0e5410d2b2a5121a9bbaf657d3704dfdc650c2830c895aa410e1d057587"
  }
]
```

## 附錄 B：實作檢查清單

**媒體**

- [ ] 每次上載均給予新的鍵（4.1）
- [ ] 檢查副檔名、所傳送的類型及起始位元組（4.3）
- [ ] 傳送所有標頭，並讓其他網站顯示檔案（4.4）
- [ ] 對私有檔案的回應，與不存在的檔案相同（4.5）

**搜尋與批量操作**

- [ ] 略去使用者不可讀取的頁面，總數亦然（5.1）
- [ ] 得出測試向量中的結果（5.2, 5.3）
- [ ] 對批量操作的每個頁面檢查權利（5.4）

**介面語言**

- [ ] 任何時候都有 `en` 的文字（6.1）
- [ ] 把插件的文字置於自身文字之下（6.3）

**點數**

- [ ] 一併儲存結餘及其帳本記錄（7.1）
- [ ] 依次嘗試插件、使用者及共用錢包，並且不拆分（7.3）
- [ ] 未付全額便不建立頁面（7.4）
- [ ] 向付款的錢包退款（7.5）
- [ ] 按測試向量收取經常性費用（7.6）

**背景工作**

- [ ] 先儲存工作才回應（8.1）
- [ ] 工作開始時再次檢查使用者（8.1）
- [ ] 保留操作 id，並且不儲存任何 token（8.2）

**設定檔**

- [ ] 不匯出密鑰、id、信任或批准（9.2, 9.3）
- [ ] 按固定次序匯入，並且不刪除任何內容（9.4）
- [ ] 回報略過了甚麼（9.4）

**審計日誌**

- [ ] 一併儲存角色或權限的變更及其事件（10.1）
- [ ] 不讓內容及個人資料進入事件（10.1）
- [ ] 讀回區段後才刪除事件（10.2）

## 附錄 C：參考 CMS 說明

*僅供參考。* 以下描述 Worker CMS，並非要求。

- 每項功能是 `src/features` 內的一個資料夾，在 `cms.features.json` 啟用。設定檔功能在 `src/core/config-transfer`。測試向量在 `test/cms-features-protocol.test.ts` 對它執行。
- 一次上載可有 10 個檔案，每個 25 MiB。`MAX_UPLOAD_MB` 可更改大小。
- 它亦為自己的畫面，在 `/media-preview/<key>` 提供圖片的小型 WebP 版本。私有檔案在 `/admin/media/<key>`，並需要 `media:regulated`。
- 它每 5 分鐘收取經常性費用，每次最多 25 項。如插件沒有回應，一小時後再試。
- 它以每步 100 個頁面執行批量操作。在插件動作之中，它只擱置 `events` 插件中複製及刪除活動的動作。
- 匯入每步最多作 25 項更改，並重複執行，直至沒有餘下項目。`MAX_IMPORT_CHANGES` 可更改數目。
- 它把審計事件封存於 Cloudflare R2，每個區段最多 1000 個。
